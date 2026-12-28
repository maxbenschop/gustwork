/**
 * What happens to this process, and to the runs in it, when Postgres goes away: a restart, a
 * failover to a standby, a network that drops connections (gustwork#370).
 *
 * - `openPool`: a pool that survives it. Node ends a process on an `error` event nobody listens
 *   to, and node-postgres emits one for every connection that drops.
 * - `ridingOut(fn)`: the statements of `fn` wait for Postgres to come back instead of failing, for
 *   up to `RIDE_OUT_MS`. For a run, which has hours of work to lose. Everything else (a page, a
 *   timer, a probe) fails at once and is asked again by whoever wanted it.
 * - `answeredWithin(ms, fn)`: the statements of `fn` fail when Postgres takes longer to answer.
 *
 * Repeating a write is only safe when it is known not to have happened. A connection that drops
 * before COMMIT was sent took its transaction with it; one that drops after may have committed.
 * So a write that is ridden out runs in a transaction whose id is read first, and a COMMIT that got
 * no answer is looked up by that id (`pg_xact_status`, which Postgres has for exactly this:
 * https://www.postgresql.org/docs/current/functions-info.html#FUNCTIONS-INFO-SNAPSHOT).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { BaseClient, BasePool } from "./tenancy";

/** How long a run waits for Postgres. The failover of a managed database takes one to two minutes. */
export const RIDE_OUT_MS = 5 * 60_000;
/**
 * How long one statement of a run may take. A server that vanished (power, network) never closes its
 * connections, and the kernel keeps resending for some 15 minutes before it gives one up.
 */
const ANSWER_MS = 20_000;
const CONNECT_MS = 10_000;

/** read_only_sql_transaction: the old primary, now a standby. */
const READ_ONLY = "25006";
/** SQLSTATEs that end a connection, or say this server can't take the statement now but one soon will. */
const LOST_STATES = new Set([
  READ_ONLY,
  "25P03", // idle_in_transaction_session_timeout, below
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now: starting up, or shutting down
  "53300", // too_many_connections: everyone reconnects at once
  "40003", // statement_completion_unknown: a COMMIT still in progress, below
]);
const LOST_SOCKETS = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "ENOTFOUND", "EAI_AGAIN"]);
/** What node-postgres says without a code. */
const LOST_MESSAGES = /^(Connection terminated|Client has encountered a connection error|Query read timeout|timeout expired)/;

/** Whether `err` (or what caused it: drizzle wraps errors) means the connection was lost, not that the statement was wrong. */
export function connectionLost(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === "string" && (code.startsWith("08") || LOST_STATES.has(code) || LOST_SOCKETS.has(code))) return true;
    if (typeof message === "string" && LOST_MESSAGES.test(message)) return true;
  }
  return false;
}

const lost = (code: string, message: string) => Object.assign(new Error(message), { code });

/** Gives up on a connection attempt nobody answers. Not the pool's own option, which also limits how long a busy pool may be waited for. */
class PatientClient extends pg.Client {
  constructor(config?: string | pg.ClientConfig) {
    super({ ...(typeof config === "string" ? { connectionString: config } : config), connectionTimeoutMillis: CONNECT_MS });
  }
}

class SteadyPool extends pg.Pool {
  /**
   * The pool listens to its idle connections only, so one that drops while it is checked out would end
   * the process. Here it goes back to the pool at once, as broken, and the borrower's `release` then
   * does nothing. That also covers drizzle, which never releases a connection whose BEGIN failed.
   */
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void): void;
  override connect(callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: (release?: unknown) => void) => void): Promise<pg.PoolClient> | void {
    // The form `pool.query` uses: it listens for itself.
    if (callback) return super.connect(callback);
    return super.connect().then((client) => {
      const release = client.release;
      let dropped = false;
      const drop = (err: Error) => {
        dropped = true;
        client.off("error", drop);
        release(err);
      };
      client.on("error", drop);
      client.release = (err) => {
        if (dropped) return;
        client.off("error", drop);
        release(err);
      };
      return client;
    });
  }
}

/** A connection pool on `connectionString` that outlives its connections. Every pool of the app is made here. */
export function openPool(connectionString: string, max: number): pg.Pool {
  const pool = new SteadyPool({ connectionString, max, Client: PatientClient, keepAlive: true, keepAliveInitialDelayMillis: 10_000 } as pg.PoolConfig);
  // An idle connection dropped: the pool has already removed it and opens another when one is needed.
  pool.on("error", (err) => console.error("[postgres] lost an idle connection:", err.message));
  return pool;
}

/**
 * What to open pg-boss with. Its pool handles connections that drop, but waits for a server that vanished as
 * long as the kernel does, and until then no queued run starts. It opens the pool with every option it is
 * given (https://github.com/timgit/pg-boss/blob/master/src/db.ts), so these are node-postgres's. The limit is
 * far above what its own upkeep of its tables takes, because that goes over the same connections.
 */
export const queueConnection = (connectionString: string, answerMs = 2 * 60_000) => ({ connectionString, query_timeout: answerMs, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });

interface Attention {
  answerMs: number;
  /** Set inside `ridingOut`. */
  repeat?: { confirm?: () => Promise<void> };
}
const attention = new AsyncLocalStorage<Attention>();

/**
 * Runs `fn`, whose statements wait for a Postgres that is away (see above). `confirm` is asked before
 * each of them: whoever does the writing may have been replaced while it waited, and says so by throwing.
 */
export function ridingOut<T>(fn: () => T | PromiseLike<T>, confirm?: () => Promise<void>): Promise<T> {
  return attend({ answerMs: ANSWER_MS, repeat: { confirm } }, fn);
}

/** Runs `fn`, whose statements fail when Postgres doesn't answer one within `ms`; its connection is then closed. Never repeats any. */
export function answeredWithin<T>(ms: number, fn: () => T | PromiseLike<T>): Promise<T> {
  return attend({ answerMs: ms }, fn);
}

/** Awaited in here: a drizzle query only runs once someone awaits it, and would then run outside. */
const attend = <T>(how: Attention, fn: () => T | PromiseLike<T>): Promise<T> => attention.run(how, async () => await fn());

/** Whether statements here are ridden out. */
export const isRidingOut = () => attention.getStore()?.repeat !== undefined;

/**
 * First in every transaction inside `ridingOut` and `answeredWithin`: its id, and limits after which the
 * server ends it by itself. Once this process has given a connection up, or is gone, the server may not
 * notice for hours, and what it still holds locked would stop the next attempt.
 */
export function transactionStart(): string {
  const ms = attention.getStore()?.answerMs ?? ANSWER_MS;
  return `select pg_current_xact_id()::text as xid, set_config('statement_timeout', '${ms + 5_000}', true), set_config('idle_in_transaction_session_timeout', '${3 * ms}', true)`;
}

/** `answer`, or a lost connection after `ms`. What still arrives later goes to `late`. */
async function inTime<T>(answer: Promise<T>, ms: number | undefined, late?: (value: T) => void): Promise<T> {
  if (ms === undefined) return answer;
  let timer: NodeJS.Timeout | undefined;
  let over = false;
  answer.then((v) => over && late?.(v), () => {});
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      over = true;
      reject(lost("ETIMEDOUT", `Postgres did not answer within ${ms / 1000} seconds`));
    }, ms);
  });
  try {
    return await Promise.race([answer, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** A connection of `base`. One that was lost fails every later statement with the reason, and never goes back into use. */
export async function checkOut(base: BasePool, prepare?: (client: BaseClient, key: object) => Promise<void>): Promise<BaseClient> {
  const ms = attention.getStore()?.answerMs;
  const taken = await inTime(base.connect(), ms, (c) => c.release());
  let broken: Error | undefined;
  const client: BaseClient = {
    query: async (...args: never[]) => {
      // A read-only server still answers, and has a transaction to roll back.
      if (broken && (broken as { code?: unknown }).code !== READ_ONLY) throw broken;
      try {
        return await inTime(taken.query(...args), ms);
      } catch (err) {
        if (connectionLost(err)) broken ??= err as Error;
        throw err;
      }
    },
    release: (err) => taken.release(err ?? broken),
  };
  if (!prepare) return client;
  try {
    await prepare(client, taken);
  } catch (err) {
    client.release(err instanceof Error ? err : true);
    throw err;
  }
  return client;
}

/** Since when Postgres is away; undefined while it answers. One for the process, so that a run that gave up waiting doesn't wait all over again with its next statement. */
let awaySince: number | undefined;

/** Runs `attempt`. Inside `ridingOut` it runs again for as long as Postgres is away, up to `RIDE_OUT_MS`. */
export async function rideOut<T>(attempt: () => Promise<T>): Promise<T> {
  const repeat = attention.getStore()?.repeat;
  let since: number | undefined;
  for (let wait = 100; ; wait = Math.min(wait * 2, 2_000)) {
    try {
      // Its own statements are not ridden out, or it would ask itself.
      if (repeat?.confirm) await answeredWithin(ANSWER_MS, repeat.confirm);
      const result = await attempt();
      if (awaySince !== undefined) console.warn(`[postgres] reachable again after ${Math.ceil((Date.now() - awaySince) / 1000)} s`);
      awaySince = undefined;
      return result;
    } catch (err) {
      if (!repeat || !connectionLost(err)) throw err;
      if (since === undefined) {
        since = Date.now();
        if (awaySince === undefined) console.warn(`[postgres] away (${reason(err)}): runs wait for it for up to ${RIDE_OUT_MS / 60_000} minutes`);
        awaySince ??= since;
      }
      if (Date.now() + wait - Math.min(since, awaySince ?? since) > RIDE_OUT_MS) throw err;
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

const reason = (err: unknown): string => {
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error ? reason(cause) : err instanceof Error ? err.message : String(err);
};

type Rows<T> = { rows: T[] };
type Query = <T>(text: string, values?: unknown[]) => Promise<Rows<T>>;

/** Whether transaction `xid` committed. Throws, to be asked again, while it is still at it. */
async function committed(connect: () => Promise<BaseClient>, xid: string): Promise<boolean> {
  const client = await connect();
  try {
    const { rows } = await (client.query as Query)<{ status: string | null }>("select pg_xact_status($1::text::xid8) as status", [xid]);
    if (rows[0]?.status === "in progress") throw lost("40003", `Transaction ${xid} is still in progress`);
    return rows[0]?.status === "committed";
  } catch (err) {
    // "transaction ID … is in the future": a standby took over that never heard of it.
    if ((err as { code?: unknown }).code === "22023") return false;
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Rides out a transaction, applying it once. `attempt` runs all of it, and calls `ready` with its id and
 * its result right before COMMIT: if that gets no answer, Postgres is asked how it ended.
 */
export function exactlyOnce<T>(connect: () => Promise<BaseClient>, attempt: (ready: (xid: string, result: T) => void) => Promise<T>): Promise<T> {
  let unanswered: { xid: string; result: T } | undefined;
  return rideOut(async () => {
    if (unanswered && (await committed(connect, unanswered.xid))) return unanswered.result;
    unanswered = undefined;
    return attempt((xid, result) => (unanswered = { xid, result }));
  });
}

/**
 * Runs one statement on a connection of its own. Inside `ridingOut` a SELECT is asked again, and anything
 * else is applied exactly once; `writes` is for a SELECT that calls a function with an effect.
 */
export async function runStatement(connect: () => Promise<BaseClient>, args: never[], opts: { writes?: boolean } = {}): Promise<unknown> {
  const first = args[0] as string | { text?: string } | undefined;
  const text = (typeof first === "string" ? first : first?.text) ?? "";
  if (!attention.getStore() || (!opts.writes && /^\s*select\b/i.test(text))) {
    return rideOut(async () => {
      const client = await connect();
      try {
        return await client.query(...args);
      } finally {
        client.release();
      }
    });
  }
  return exactlyOnce(connect, async (ready) => {
    const client = await connect();
    const query = client.query as Query;
    try {
      await query("begin");
      const { rows } = await query<{ xid: string }>(transactionStart());
      let result: unknown;
      try {
        result = await client.query(...args);
      } catch (err) {
        await query("rollback");
        throw err;
      }
      ready(rows[0]!.xid, result);
      await query("commit");
      return result;
    } finally {
      client.release();
    }
  });
}
