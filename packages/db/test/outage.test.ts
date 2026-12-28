/**
 * gustwork#370: Postgres restarting, failing over or dropping connections must not end the process,
 * and must cost a run nothing but the wait. Real node-postgres connections to a PGlite that a test
 * can take away (../src/testing-server.ts).
 */
import { once } from "node:events";
import net from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { bigserial, pgTable, text } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claimNextRun, createDb } from "../src/index";
import { listen } from "../src/listen";
import { answeredWithin, connectionLost, openPool, RIDE_OUT_MS, ridingOut } from "../src/outage";
import { organizations, runs, workspaces } from "../src/schema";
import { basePool, contextDb, resolve, scopedDb, systemDb, type BasePool } from "../src/tenancy";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import { servePglite, type PgliteServer } from "../src/testing-server";

const notes = pgTable("notes", { id: bigserial("id", { mode: "number" }).primaryKey(), body: text("body").notNull() });

let pg: PGlite;
let server: PgliteServer;
let pool: ReturnType<typeof openPool>;
let db: ReturnType<typeof scopedDb>;
/** What is in the table, asked past the server under test. */
const stored = async () => (await pg.query<{ body: string }>("select body from notes order by id")).rows.map((r) => r.body);
/** Faults for the first statements that match, one each; what is left of `faults` hasn't happened. */
const failing = (faults: [RegExp, "before" | "after" | "silence"][]) => {
  server.fault = (statement) => {
    const i = faults.findIndex(([match]) => match.test(statement));
    return i < 0 ? undefined : faults.splice(i, 1)[0]![1];
  };
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  pg = await migratedPglite();
  await pg.exec("create table notes (id bigserial primary key, body text not null)");
  server = await servePglite(pg, { role: null });
}, 60_000);
afterAll(() => server.close());
beforeEach(async () => {
  await pg.exec("truncate notes");
  pool = openPool(server.url, 2);
  db = scopedDb(pool as unknown as BasePool, () => null);
});
afterEach(async () => {
  server.fault = () => undefined;
  // Doesn't wait for a connection a failed test still holds.
  await Promise.race([pool.end(), pause(200)]);
});

describe("a connection that drops", () => {
  const g = globalThis as { __gustworkPool?: unknown; __gustworkSystemDb?: unknown };
  beforeEach(() => {
    process.env.DATABASE_URL = server.url;
    delete g.__gustworkPool;
    delete g.__gustworkSystemDb;
  });

  // Node ends the process on an "error" event without a listener; here Vitest reports it as an unhandled error.
  it("while it is idle is replaced, in every pool of the app", async () => {
    const handles = [contextDb(() => null), systemDb(), createDb()];
    for (const h of handles) await h.execute(sql`select 1`);
    await server.stop();
    await pause(20);
    await server.start();
    for (const h of handles) expect((await h.execute(sql`select 2 as n`)).rows).toEqual([{ n: 2 }]);
    server.reset();
    await pause(20);
    for (const h of handles) expect((await h.execute(sql`select 3 as n`)).rows).toEqual([{ n: 3 }]);
  });

  it("in the middle of a statement fails that statement only", async () => {
    const handle = contextDb(() => null);
    failing([[/pg_sleep/, "before"]]);
    await expect(handle.execute(sql`select pg_sleep(0)`)).rejects.toThrow();
    failing([[/transaction_sleep/, "before"]]);
    await expect(handle.transaction(async (tx) => void (await tx.execute(sql`select 'transaction_sleep'`)))).rejects.toThrow();
    // While it is checked out and nothing runs on it.
    const client = await basePool().connect();
    server.reset();
    await pause(20);
    expect(() => client.release()).not.toThrow();
    await expect(resolve("sole", "")).resolves.toBeNull();
    expect(basePool().totalCount).toBe(1);
  });

  it("before a transaction began doesn't use up the pool", async () => {
    const max = systemDb();
    server.fault = (statement) => (/^begin/.test(statement) ? "before" : undefined);
    // The system pool has four connections, and drizzle never gives one back whose BEGIN failed.
    for (let i = 0; i < 6; i++) await expect(max.transaction(async () => {})).rejects.toThrow();
    server.fault = () => undefined;
    await expect(max.transaction(async (tx) => (await tx.execute(sql`select 4 as n`)).rows)).resolves.toEqual([{ n: 4 }]);
  });
});

describe("ridingOut", () => {
  const add = (body: string) => db.insert(notes).values({ body }).returning();

  it("waits for a Postgres that restarts, and stores each write once and in order", async () => {
    await ridingOut(async () => {
      await add("before");
      const wrote = (async () => {
        for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
          await add(`during ${n}`);
          await pause(20);
        }
      })();
      const counted = pause(60).then(() => db.select().from(notes));
      await pause(50);
      await server.stop();
      await pause(700);
      await server.start();
      await wrote;
      expect((await counted).length).toBeGreaterThan(0);
    });
    expect(await stored()).toEqual(["before", ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `during ${n}`)]);
  });

  it.each<[string, [RegExp, "before" | "after"][]]>([
    ["before BEGIN", [[/^begin/, "before"]]],
    ["before the write", [[/^insert/, "before"]]],
    ["after the write", [[/^insert/, "after"]]],
    ["before COMMIT", [[/^commit/, "before"]]],
    ["after COMMIT", [[/^commit/, "after"]]],
    ["after COMMIT, and again when it asks about it", [[/^commit/, "after"], [/pg_xact_status/, "before"], [/pg_xact_status/, "after"]]],
    ["at every one of those", [[/^begin/, "after"], [/^insert/, "before"], [/^insert/, "after"], [/^commit/, "before"], [/^commit/, "after"]]],
  ])("applies a write once when the connection drops %s", async (_when, faults) => {
    failing(faults);
    const [row] = await ridingOut(() => add("one"));
    expect(faults).toEqual([]);
    expect(await stored()).toEqual(["one"]);
    // The answer is the one that was stored, not of an attempt that was rolled back.
    expect((await pg.query("select id::int from notes")).rows).toEqual([{ id: row!.id }]);
  });

  it.each<[string, [RegExp, "before" | "after"][], number]>([
    ["in the middle", [[/two/, "after"]], 2],
    ["before COMMIT", [[/^commit/, "before"]], 2],
    ["after COMMIT", [[/^commit/, "after"]], 1],
  ])("applies a transaction once when the connection drops %s", async (_when, faults, attempts) => {
    failing(faults);
    let ran = 0;
    const result = await ridingOut(() =>
      db.transaction(async (tx) => {
        ran++;
        await tx.insert(notes).values({ body: "one" });
        await tx.execute(sql`insert into notes (body) values ('two')`);
        return `attempt ${ran}`;
      }),
    );
    expect(faults).toEqual([]);
    expect(await stored()).toEqual(["one", "two"]);
    expect([ran, result]).toEqual([attempts, `attempt ${attempts}`]);
  });

  it("waits for a primary when it is connected to a standby, and drops that connection", async () => {
    await pg.exec("set default_transaction_read_only = on");
    setTimeout(() => void pg.exec("set default_transaction_read_only = off"), 300);
    const connections = new Set<unknown>();
    pool.on("connect", (client) => connections.add(client));
    await ridingOut(async () => {
      await add("one");
      await db.transaction(async (tx) => tx.insert(notes).values({ body: "two" }));
    });
    expect(await stored()).toEqual(["one", "two"]);
    expect(connections.size).toBeGreaterThan(1);
    expect(pool.totalCount).toBe(1);
  });

  it("claims one run when the answer to the claim is lost", async () => {
    const system = pgliteSystemDb(pg);
    const [org] = await system.insert(organizations).values({ name: "Acme" }).returning();
    const [ws] = await system.insert(workspaces).values({ organizationId: org!.id, name: "API", repo: "acme/api" }).returning();
    const queued = { organizationId: org!.id, workspaceId: ws!.id, blueprint: "plan", model: "m", harness: "claude-code" };
    await system.insert(runs).values([queued, queued] as never);
    failing([[/^commit/, "after"]]);
    const claimed = await ridingOut(() => claimNextRun("w1", null, pool as unknown as BasePool));
    const running = await system.select({ id: runs.id }).from(runs).where(eq(runs.status, "running"));
    expect(running).toEqual([{ id: claimed!.runId }]);
  });

  it("repeats nothing that failed for another reason", async () => {
    let tried = 0;
    server.fault = (statement) => void (/nowhere/.test(statement) && tried++);
    await ridingOut(async () => {
      await expect(db.execute(sql`insert into nowhere values (1)`)).rejects.toMatchObject({ cause: { code: "42P01" } });
      await expect(db.transaction(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
      await expect(add(null as never)).rejects.toMatchObject({ cause: { code: "23502" } });
      await add("fine");
    });
    expect(tried).toBe(1);
    expect(await stored()).toEqual(["fine"]);
  });

  it("asks whether the write is still wanted, also after the wait", async () => {
    let asked = 0;
    failing([[/^insert/, "before"]]);
    const write = ridingOut(
      () => add("late"),
      async () => {
        // Its own statements don't wait, and don't ask in turn.
        await db.execute(sql`select 1`);
        if (++asked > 1) throw new Error("replaced");
      },
    );
    await expect(write).rejects.toMatchObject({ cause: { message: "replaced" } });
    expect(await stored()).toEqual([]);
  });

  it("is not for everyone: elsewhere a statement fails at once", async () => {
    await db.execute(sql`select 1`);
    await server.stop();
    const started = Date.now();
    const err = await add("lost").then(() => undefined, (e: unknown) => e);
    expect(connectionLost(err)).toBe(true);
    await expect(db.transaction(async (tx) => tx.insert(notes).values({ body: "lost" }))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
    await server.start();
    expect(await stored()).toEqual([]);
  });
});

describe("a server that vanished without closing its connections", () => {
  afterEach(() => void vi.useRealTimers());
  /** Lets fake time pass until `work` is done; sockets and PGlite take real time in between. */
  const passing = async <T>(work: Promise<T>): Promise<T> => {
    let done = false;
    void work.catch(() => {}).then(() => (done = true));
    while (!done) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((r) => setImmediate(r));
    }
    return work;
  };

  it("answeredWithin gives a statement up, and its connection", async () => {
    failing([[/hanging/, "silence"], [/^insert/, "silence"]]);
    await answeredWithin(100, async () => {
      const err = await db.execute(sql`select 'hanging'`).then(() => undefined, (e: unknown) => e);
      expect(connectionLost(err)).toBe(true);
      expect(pool.totalCount).toBe(0);
      await expect(db.insert(notes).values({ body: "hanging" })).rejects.toThrow();
      expect(pool.totalCount).toBe(0);
      expect((await db.execute(sql`select 5 as n`)).rows).toEqual([{ n: 5 }]);
    });
    expect(await stored()).toEqual([]);
  });

  it("answeredWithin also covers the wait for a free connection, and gives that one back", async () => {
    const taken = await Promise.all([pool.connect(), pool.connect()]);
    const err = await answeredWithin(50, () => db.execute(sql`select 1`)).then(() => undefined, (e: unknown) => e);
    expect(connectionLost(err)).toBe(true);
    for (const c of taken) c.release();
    await pause(20);
    expect([pool.idleCount, pool.totalCount]).toEqual([2, 2]);
  });

  it("ridingOut goes on over a new connection", async () => {
    await db.execute(sql`select 1`);
    failing([[/^insert/, "silence"]]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await passing(ridingOut(() => db.insert(notes).values({ body: "one" })));
    expect(await stored()).toEqual(["one"]);
  });

  it("ridingOut ends after a few minutes, and what follows doesn't wait all over again", async () => {
    await server.stop();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let failed: unknown;
    const started = Date.now();
    const [gaveUp, over] = await passing(
      ridingOut(async () => {
        await db.insert(notes).values({ body: "lost" }).catch((e: unknown) => (failed = e));
        const waited = Date.now() - started;
        await expect(db.select().from(notes)).rejects.toThrow();
        return [waited, Date.now() - started];
      }),
    );
    expect(connectionLost(failed)).toBe(true);
    expect(gaveUp).toBeGreaterThan(RIDE_OUT_MS - 10_000);
    expect(gaveUp).toBeLessThan(RIDE_OUT_MS + 10_000);
    expect(over! - gaveUp!).toBeLessThan(5_000);
    vi.useRealTimers();
    await server.start();
    await ridingOut(() => db.insert(notes).values({ body: "back" }));
    expect(await stored()).toEqual(["back"]);
  });
});

describe("listen", () => {
  it("tries again when a server takes its connection and never answers", async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => void sockets.push(socket.on("error", () => {}))).listen(0, "127.0.0.1");
    await once(silent, "listening");
    const connected = async (n: number) => {
      while (sockets.length < n) await new Promise((r) => setImmediate(r));
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = listen("gustwork_test", () => {}, { url: `postgres://gustwork:x@127.0.0.1:${(silent.address() as net.AddressInfo).port}/gustwork` });
    try {
      await connected(1);
      await vi.advanceTimersByTimeAsync(10_000);
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(2_000);
      await connected(2);
    } finally {
      vi.useRealTimers();
      stop();
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  });
});
