import { DEFAULT_MAX_IDLE_MS, planRecovery, timeLimitMs, type Blueprint, type SandboxInfo } from "@gustwork/core";
import { answeredWithin, connectionLost, explicitOrganization, notifySession, rideOut, ridingOut, runEvents, runs, runWip, startNextTurn, strandedSessions, takeovers, withOrganization, type Db } from "@gustwork/db";
import { and, eq, gte, inArray, isNull, lt, notExists, or, sql, type SQL } from "drizzle-orm";
import { liveWorkers, WORKER_GONE_MS } from "./live-workers";
import type { Tx } from "./notifications";
import { keptWork, savedWorkNote } from "./saved-work";

/*
 * Durable runs (docs/architecture.md). While a worker executes a run it
 * writes a heartbeat to the run's row every few seconds. The same write tells
 * it when the run was cancelled in the web app, so it can stop the run within
 * seconds. Every worker also reaps runs whose heartbeat went stale (their
 * worker crashed or was killed): it re-queues them from their last finished
 * step when that is safe, and fails them with a clear reason when it is not.
 *
 * This module holds only the database side of that, so it can be tested
 * against a real Postgres (test/durable.test.ts). Executing runs is ./execute.ts.
 */

export const HEARTBEAT_MS = 3_000;
/** A heartbeat older than this means the worker is gone. Generous, so a slow database doesn't trigger it. */
export const STALE_MS = 45_000;
export const REAP_EVERY_MS = 15_000;
/** How old the last word from Postgres may be on whose run it is. Under STALE_MS, so no reaper can have given the run away since. */
export const CONFIRMED_MS = 30_000;
/** A heartbeat Postgres doesn't answer in this time has failed; the next one goes over another connection. */
const BEAT_ANSWER_MS = 10_000;
/** Heartbeat a worker writes when it hands a run back on shutdown. */
export const HANDED_OFF = new Date(0);
/**
 * A run a worker is executing. While a person has taken the sandbox over the run is
 * "taken_over": the agent waits, but the worker still holds the run and its sandbox, so
 * it heartbeats, can be cancelled, and is reaped exactly like a running one.
 */
export const EXECUTING = ["running", "taken_over"] as const;

/** Why a worker stopped one of its runs early. */
export class Stop extends Error {
  constructor(
    readonly kind: "cancelled" | "time_limit" | "shutdown" | "lost",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Draining (GUSTWORK_WORKER_DRAIN_SECONDS): a worker told to stop takes no new work and gives the runs it
 * holds this long to finish before it hands the rest off. Resolves true once `active` is empty, false when
 * the time is up or `signal` aborts (a second SIGTERM).
 */
export async function waitUntilIdle(active: { readonly size: number }, ms: number, opts: { pollMs?: number; signal?: AbortSignal; now?: () => number } = {}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const deadline = now() + ms;
  while (active.size > 0) {
    const left = deadline - now();
    if (left <= 0 || opts.signal?.aborted) return false;
    await new Promise<void>((done) => {
      const timer = setTimeout(finish, Math.min(opts.pollMs ?? 1000, left));
      function finish() {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", finish);
        done();
      }
      opts.signal?.addEventListener("abort", finish, { once: true });
    });
  }
  return true;
}

/**
 * An idle pooled sandbox older than this was left by a dead worker: live pools
 * replace theirs after DEFAULT_MAX_IDLE_MS.
 */
export const ORPHAN_IDLE_MS = 2 * DEFAULT_MAX_IDLE_MS;

/** The sandboxes on this worker's Docker host, by the run they belong to. */
export interface SandboxHost {
  list(): Promise<SandboxInfo[]>;
  remove(id: string): Promise<void>;
}

/** Ends every open take-over of a run: the run finished, was stopped, or lost its worker. */
export async function closeTakeovers(db: Pick<Db, "update">, runId: string, at = new Date()) {
  await db
    .update(takeovers)
    .set({ endedAt: at, handedBackAt: sql`coalesce(${takeovers.handedBackAt}, ${at.toISOString()}::timestamptz)` })
    .where(and(eq(takeovers.runId, runId), isNull(takeovers.endedAt)));
}

export interface DurableRunsOptions {
  db: Db;
  workerId: string;
  blueprints: Map<string, Blueprint>;
  /** The blueprint a run follows, when the name alone isn't enough (a repo's own, saved on the run). Defaults to `blueprints`. */
  blueprintOf?(run: typeof runs.$inferSelect): Blueprint | undefined;
  /** Puts a re-queued run back on the run queue. */
  enqueue(runId: string): Promise<void>;
  /**
   * Tells people about a run the reaper fails (it can't be resumed, or re-queuing it failed), like about any
   * other. Called in the transaction that fails it, to write down what they are told: a worker that dies right
   * after leaves nobody waiting (gustwork#456). What it returns runs after the commit; its errors are logged.
   */
  onFailed?(tx: Tx, run: typeof runs.$inferSelect, reason: string): Promise<() => Promise<void>>;
  sandboxes: SandboxHost;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * One execution of a run. When a worker goes quiet the reaper gives its run to another execution, maybe
 * in that same worker (gustwork#375), so what may be written depends on the execution and not on the
 * worker. `resumes` tells two of one worker apart: the reaper counts it up whenever it takes a run away.
 */
interface Execution {
  run: typeof runs.$inferSelect;
  controller: AbortController;
  /** The run's row, as long as it is this execution's. */
  mine: SQL | undefined;
  /** The organization it was claimed for (undefined: the install's only one), so the heartbeat can scope itself. */
  org: string | null | undefined;
  /** When Postgres was last asked and said the run is this execution's. */
  confirmedAt: number;
  /** Another execution has the run. */
  lost?: Stop;
  /** The result is written, or the run handed off: all that is left is cleaning up, and nobody asks any more whose run it is. */
  over: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DurableRuns = ReturnType<typeof durableRuns>;

export function durableRuns({ db, workerId, blueprints, blueprintOf = (run) => blueprints.get(run.blueprint), enqueue, onFailed, sandboxes, now = Date.now, log = console.log }: DurableRunsOptions) {
  /**
   * A run the reaper failed never reaches the end of `execute`, which is where a finished turn
   * hands over to the messages that queued behind it. Without this they would wait until someone
   * sent another one (docs/architecture.md, "One turn at a time").
   */
  const nextTurn = async (run: Pick<typeof runs.$inferSelect, "sessionId">) => {
    if (!run.sessionId) return;
    try {
      await startNextTurn(db, run.sessionId, enqueue);
    } catch (err) {
      log(`[reaper] could not start the next turn of session ${run.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /**
   * Fails a run no worker has, if it is still as `where` says, and tells everyone: why is in its timeline, and
   * what else people hear is up to `onFailed`. False when another reaper was first.
   */
  const giveUp = async (run: typeof runs.$inferSelect, where: SQL | undefined, reason: string, set: Partial<typeof runs.$inferInsert> = {}): Promise<boolean> => {
    const at = new Date(now());
    const tell = await db.transaction(async (tx) => {
      const [ok] = await tx.update(runs).set({ ...set, status: "failed", error: reason, finishedAt: at }).where(where).returning({ id: runs.id });
      if (!ok) return undefined;
      await closeTakeovers(tx, run.id, at);
      await tx.insert(runEvents).values({ runId: run.id, event: { type: "needs_human", reason } });
      return onFailed ? onFailed(tx, run, reason) : async () => {};
    });
    if (!tell) return false;
    log(`[reaper] failed run ${run.id}: ${reason}`);
    await tell().catch((err) => log(`[reaper] could not tell everyone about run ${run.id}: ${err instanceof Error ? err.message : String(err)}`));
    await nextTurn(run);
    return true;
  };
  /** Take-overs of a run whose worker is gone can never be handed back: close them, so the next attempt starts free. */
  const endTakeovers = (runId: string) => closeTakeovers(db, runId, new Date(now()));
  /** What this worker is executing right now, by run. */
  const active = new Map<string, Execution>();
  /**
   * When this worker last failed to reach Postgres. The others probably failed too, and their heartbeats
   * are then old while their runs are fine: a reaper that is back first must not take those away.
   */
  let awayAt = -Infinity;
  const noticingOutage = (work: () => Promise<void>): Promise<void> =>
    work().catch((err: unknown) => {
      if (connectionLost(err)) awayAt = now();
      throw err;
    });

  const lose = (e: Execution, message: string) => {
    e.lost = new Stop("lost", message);
    e.controller.abort(e.lost);
  };

  /** Refreshes the heartbeats of `theirs`, the executions of one organization, and stops those whose run was cancelled or taken from them. */
  function beat(theirs: Execution[]): Promise<void> {
    const at = now();
    const refresh = async () => {
      const still = new Set((await db.update(runs).set({ heartbeatAt: new Date(at) }).where(or(...theirs.map((e) => e.mine))).returning({ id: runs.id })).map((r) => r.id));
      for (const e of theirs) {
        if (still.has(e.run.id)) {
          e.confirmedAt = at;
          continue;
        }
        // Either cancelled, or reaped while this worker stalled (re-queued or failed elsewhere).
        const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, e.run.id));
        if (e.over) continue; // It wrote its own result just now.
        if (!row || row.status === "cancelled") e.controller.abort(new Stop("cancelled", "Cancelled"));
        else lose(e, "Another worker took over this run after this one stopped heartbeating.");
      }
    };
    const org = theirs[0]!.org;
    return noticingOutage(() => answeredWithin(BEAT_ANSWER_MS, () => (org === undefined ? refresh() : withOrganization(org, refresh))));
  }

  /**
   * Takes a queued run for this worker, in one statement: a re-queued run may have a second job, and
   * only one may win. Returns nothing when the run was cancelled or already picked up. Call `release`
   * when the run is done.
   *
   * `claimed`: the fair queue (`claimNextRun` in @gustwork/db) already marked the run running for this
   * worker in the database; this only takes it on here.
   */
  async function claim(runId: string, opts: { claimed?: boolean } = {}) {
    const at = now();
    const heartbeatAt = new Date(at);
    const [run] = opts.claimed
      ? await db.update(runs).set({ heartbeatAt }).where(and(eq(runs.id, runId), inArray(runs.status, EXECUTING), eq(runs.workerId, workerId))).returning()
      : await db
          .update(runs)
          .set({ status: "running", startedAt: sql`coalesce(${runs.startedAt}, now())`, workerId, heartbeatAt })
          .where(and(eq(runs.id, runId), eq(runs.status, "queued")))
          .returning();
    if (!run) return undefined;
    const mine = and(eq(runs.id, run.id), inArray(runs.status, EXECUTING), eq(runs.workerId, workerId), eq(runs.resumes, run.resumes));
    const execution: Execution = { run, controller: new AbortController(), mine, org: explicitOrganization(), confirmedAt: at, over: false };
    const earlier = active.get(run.id);
    if (earlier && !earlier.over) lose(earlier, "This worker started the run again after it had stopped heartbeating.");
    active.set(run.id, execution);
    const ask = () => ridingOut(() => rideOut(() => beat([execution])));

    return {
      run,
      /** Stops this execution. */
      controller: execution.controller,
      /** The run's row, as long as it is this execution's: the condition of every write to it. */
      mine,
      /** Whether another execution has the run. */
      lost: () => execution.lost !== undefined,
      /**
       * Throws `Stop` ("lost") once another execution has the run. Asked before everything this one writes,
       * pushes or posts. Postgres is only asked when the last heartbeat is old, and waited for when it is away.
       */
      async confirm() {
        if (!execution.over && !execution.lost && now() - execution.confirmedAt >= CONFIRMED_MS) await ask();
        if (execution.lost) throw execution.lost;
      },
      /**
       * Writes how the run ended, and in the same transaction what `record` writes about it. False when that is
       * not this execution's to say: the run was cancelled, or another one has it.
       */
      async finish(end: Pick<typeof runs.$inferInsert, "status" | "error" | "prUrl">, record?: (tx: Tx) => Promise<void>): Promise<boolean> {
        const done = await db.transaction(async (tx) => {
          const [row] = await tx.update(runs).set({ ...end, finishedAt: new Date() }).where(mine).returning({ id: runs.id });
          if (row) await record?.(tx);
          return row !== undefined;
        });
        if (done) execution.over = true;
        else await ask();
        return done;
      },
      /**
       * Hands a run this worker stopped for shutdown back. The heartbeat goes stale right away, so the
       * next reaper resumes the run without waiting, and its epoch value tells the reaper this was a
       * hand-off, not a crash.
       */
      async handOff() {
        execution.over = true;
        await db.update(runs).set({ heartbeatAt: HANDED_OFF }).where(mine);
      },
      release() {
        execution.over = true;
        if (active.get(run.id) === execution) active.delete(run.id);
      },
    };
  }

  /** Stops every run for shutdown; each destroys its sandbox and hands itself off. */
  function stopAll() {
    for (const e of active.values()) e.controller.abort(new Stop("shutdown", "The worker is shutting down"));
  }

  /** Refreshes this worker's heartbeats, and stops runs that were cancelled or taken from it. */
  async function heartbeat() {
    const held = [...active.values()].filter((e) => !e.over && !e.lost);
    // The runs may belong to several organizations: one update for each, scoped to it. One that fails doesn't hold up the others.
    const orgs = [...new Set(held.map((e) => e.org))];
    const beats = await Promise.allSettled(orgs.map((org) => beat(held.filter((e) => e.org === org))));
    for (const b of beats) if (b.status === "rejected") throw b.reason;
  }

  /** Re-queues or fails the runs of one organization whose worker stopped heartbeating, and removes sandboxes nobody runs anymore. */
  async function reapOne() {
    const at = now();
    const cutoff = new Date(at - STALE_MS);
    // Just after an outage every heartbeat is old. Only what was handed off is certain then.
    const settling = at - awayAt < STALE_MS;
    const stale = settling ? eq(runs.heartbeatAt, HANDED_OFF) : or(lt(runs.heartbeatAt, cutoff), and(isNull(runs.heartbeatAt), lt(runs.startedAt, cutoff)));
    const rows = await db.select().from(runs).where(and(inArray(runs.status, EXECUTING), stale));
    for (const run of rows) {
      // It is being executed right here: this worker stalled, and its next heartbeat is on the way.
      const here = active.get(run.id);
      if (here && !here.lost) continue;
      const bp = blueprintOf(run);
      const started = (run.startedAt ?? run.createdAt).getTime();
      // A worker that shut down cleanly handed the run over: that is a deploy, not a crash, so it
      // doesn't count toward MAX_RESUMES (the time limit still bounds the run).
      const handedOff = run.heartbeatAt?.getTime() === HANDED_OFF.getTime();
      // A run without a worker id was started before workers recorded progress: we can't tell what it did.
      const decision = run.workerId
        ? planRecovery({ blueprint: bp, checkpoint: run.checkpoint, resumes: run.resumes, handedOff, deadline: bp ? started + timeLimitMs(bp) : 0, now: at })
        : ({ action: "fail", reason: "The worker running this run stopped, and the run is too old to resume. Start it again." } as const);
      // Repeat the staleness test in the update: only one worker may act on the run.
      const claimStale = and(eq(runs.id, run.id), inArray(runs.status, EXECUTING), stale);
      // The sandbox died with the worker: nobody can attach to it, and whoever had taken it over has lost it.
      const gone = { sandboxId: null, sandboxEndpoints: null, sandboxExpiresAt: null };
      const driving = run.status === "taken_over" ? " Whoever had taken the run over lost the sandbox with it: changes that were not pushed are gone." : "";
      if (decision.action === "resume") {
        const [ok] = await db
          .update(runs)
          .set({ status: "queued", resumes: handedOff ? run.resumes : run.resumes + 1, workerId: null, heartbeatAt: null, ...gone })
          .where(claimStale)
          .returning({ id: runs.id });
        if (!ok) continue;
        await endTakeovers(run.id);
        log(`[reaper] resuming run ${run.id}`);
        const why = handedOff ? "The worker running this shut down" : "The worker running this stopped (crash or restart)";
        await db.insert(runEvents).values({
          runId: run.id,
          event: { type: "log", step: "worker", message: `${why}.${driving} Re-queued to continue from the last finished step.` },
        });
        try {
          await enqueue(run.id);
        } catch (err) {
          const error = `Could not re-queue the run after its worker stopped: ${err instanceof Error ? err.message : String(err)}`;
          await giveUp(run, and(eq(runs.id, run.id), eq(runs.status, "queued")), error);
        }
        if (run.sessionId) await notifySession(db, run.sessionId);
      } else {
        // The agent work saved for a resume stays for the next run on the branch (gustwork#372).
        await giveUp(run, claimStale, decision.reason + (await savedWorkNote(db, run)), gone);
      }
    }
    for (const sessionId of await strandedSessions(db)) {
      log(`[reaper] session ${sessionId} still waited for a run that had ended`);
      await nextTurn({ sessionId });
    }
    await dropFinishedWip();
    if (!settling) await removeOrphanSandboxes(cutoff);
  }

  /**
   * Removes the agent work saved for runs that can no longer go on with it: it holds the agent's changes
   * unredacted. A run that can still resume keeps its own (gustwork#236), and one that ended without being able
   * to push leaves it for the next run on its branch, for a few days (gustwork#372). The worker removes the rest as its
   * run ends; this catches the runs that end elsewhere, such as a handed-off one cancelled while it waited in the queue.
   */
  async function dropFinishedWip() {
    const inUse = db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runWip.runId), or(inArray(runs.status, ["queued", ...EXECUTING]), keptWork(now()))));
    const dropped = await db.delete(runWip).where(notExists(inUse)).returning({ runId: runWip.runId });
    if (dropped.length) log(`[reaper] removed the saved agent work of ${dropped.length} finished ${dropped.length === 1 ? "run" : "runs"}`);
  }

  /**
   * Sandboxes on this Docker host whose run is no longer running anywhere (its worker died, or it was re-queued).
   * A finished run's sandbox stays until `sandboxExpiresAt`, which its worker moves forward while someone is attached.
   */
  async function removeOrphanSandboxes(cutoff: Date) {
    const all = await sandboxes.list();
    const idle = all.filter((b) => !b.runId && b.idleSince !== undefined);
    // One that says which worker's pool it waits in goes as soon as that worker is known to be gone: it takes memory, and keeps a snapshot in use.
    const running = idle.some((b) => b.worker) ? await liveWorkers(db, workerId, now()) : undefined;
    for (const b of idle) {
      const limit = b.worker && !running!.has(b.worker) ? WORKER_GONE_MS : ORPHAN_IDLE_MS;
      if (now() - b.idleSince! < limit) continue;
      log(`[reaper] removing idle pooled sandbox ${b.id.slice(0, 12)}, left by a worker that stopped`);
      await sandboxes.remove(b.id);
    }
    const boxes = all.filter((b) => b.runId && UUID.test(b.runId));
    if (!boxes.length) return;
    const live = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.id, [...new Set(boxes.map((b) => b.runId!))]),
          // Still executing (a taken-over run included), or finished and kept for people to attach to (HALL-32).
          or(and(inArray(runs.status, EXECUTING), gte(runs.heartbeatAt, cutoff)), gte(runs.sandboxExpiresAt, new Date(now()))),
        ),
      );
    const keep = new Set(live.map((r) => r.id));
    for (const b of boxes) {
      if (keep.has(b.runId!) || active.has(b.runId!)) continue;
      log(`[reaper] removing sandbox ${b.id.slice(0, 12)} of run ${b.runId}`);
      await sandboxes.remove(b.id);
    }
  }

  /** `reapOne`, for every organization `each` calls it for. */
  const reap = (each: (one: () => Promise<void>) => Promise<void> = (one) => one()) => noticingOutage(() => each(() => noticingOutage(reapOne)));

  return { active, claim, stopAll, heartbeat, reap };
}
