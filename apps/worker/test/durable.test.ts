import { KEEP_UNPUSHED_DAYS, MAX_RESUMES, parseBlueprint, type Checkpoint, type SandboxInfo } from "@gustwork/core";
import { messages, runEvents, runs, runWip, sandboxWorkers, sessions, takeovers, workspaces, type Db } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONFIRMED_MS, durableRuns, HANDED_OFF, ORPHAN_IDLE_MS, STALE_MS, Stop, type SandboxHost } from "../src/durable";
import { recordEnd } from "../src/run-end";
import { goesAway, testDb } from "./db";

/*
 * The worker's durable-run code against a real Postgres (PGlite by default, see ./db.ts):
 * claiming runs, heartbeats, the reaper and shutdown hand-offs. Each "worker" here is one
 * durableRuns() instance with its own id, sharing the database like real workers do.
 */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const blueprint = parseBlueprint(`
name: build
use: implement
steps:
  - { id: provision, kind: provision }
  - { id: clone, kind: clone }
  - { id: implement, kind: agent, prompt: "Do it" }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "Done", body: "Done" }
`);
const blueprints = new Map([[blueprint.name, blueprint]]);
const checkpoint = (...completed: string[]): Checkpoint => ({ completed, vars: {}, prs: [] });

/** A worker: its durable-run state, plus what it enqueued, removed and reported as failed. */
function worker(id: string, opts: { db?: Db; now?: () => number; boxes?: SandboxInfo[]; enqueue?: (runId: string) => Promise<void> } = {}) {
  const enqueued: string[] = [];
  const removed: string[] = [];
  const failed: { runId: string; reason: string }[] = [];
  const sandboxes: SandboxHost = { list: async () => opts.boxes ?? [], remove: async (b) => void removed.push(b) };
  const w = durableRuns({
    db: opts.db ?? db,
    workerId: id,
    blueprints,
    sandboxes,
    now: opts.now,
    log: () => {},
    enqueue: opts.enqueue ?? (async (runId) => void enqueued.push(runId)),
    onFailed: async (tx, run, reason) => {
      await recordEnd(tx, { recordRun: async () => [] }, run, { status: "failed", error: reason });
      return async () => void failed.push({ runId: run.id, reason });
    },
  });
  return Object.assign(w, { enqueued, removed, failed });
}
/** A worker whose clock is past every current heartbeat's staleness limit. */
const later = (id: string, opts: Parameters<typeof worker>[1] = {}) => worker(id, { now: () => Date.now() + STALE_MS + 1_000, ...opts });

let sessionId: string;
let workspaceId: string;
beforeEach(async () => {
  await db.reset();
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Durable runs" }).returning();
  sessionId = s!.id;
});

async function queuedRun(values: Partial<typeof runs.$inferInsert> = {}) {
  const [run] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: "build", model: "m", harness: "claude-code", checkpoint: checkpoint("provision", "clone"), ...values })
    .returning();
  return run!;
}
const row = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
const events = async (id: string) => (await db.select().from(runEvents).where(eq(runEvents.runId, id)).orderBy(asc(runEvents.id))).map((e) => e.event);

describe("claiming a run", () => {
  it("moves it from queued to running for exactly one worker", async () => {
    const run = await queuedRun();
    const [a, b] = [worker("a"), worker("b")];
    const [ca, cb] = await Promise.all([a.claim(run.id), b.claim(run.id)]);
    expect([ca, cb].filter(Boolean)).toHaveLength(1);
    const winner = ca ? "a" : "b";
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: winner, startedAt: expect.any(Date), heartbeatAt: expect.any(Date) });
    expect((ca ? a : b).active.has(run.id)).toBe(true);
    expect((ca ? b : a).active.has(run.id)).toBe(false);
  });

  it("takes on a run the hosted fair queue already marked running for it, and no one else's", async () => {
    const run = await queuedRun({ status: "running", workerId: "a", startedAt: new Date(), heartbeatAt: new Date() });
    expect(await worker("b").claim(run.id, { claimed: true })).toBeUndefined();
    const a = worker("a");
    const claimed = await a.claim(run.id, { claimed: true });
    expect(claimed?.run.id).toBe(run.id);
    expect(a.active.has(run.id)).toBe(true);
  });

  it("does not take a cancelled run", async () => {
    const run = await queuedRun({ status: "cancelled" });
    expect(await worker("a").claim(run.id)).toBeUndefined();
    expect((await row(run.id)).status).toBe("cancelled");
  });

  it("keeps the first start time when a resumed run is claimed again", async () => {
    const startedAt = new Date(Date.now() - 3_600_000);
    const run = await queuedRun({ startedAt, resumes: 1 });
    await worker("a").claim(run.id);
    expect((await row(run.id)).startedAt).toEqual(startedAt);
  });
});

describe("heartbeat", () => {
  it("refreshes the heartbeat of runs the worker still owns", async () => {
    const run = await queuedRun();
    const a = worker("a");
    const { controller } = (await a.claim(run.id))!;
    await db.update(runs).set({ heartbeatAt: new Date(Date.now() - 10_000) }).where(eq(runs.id, run.id));
    await a.heartbeat();
    expect(Date.now() - (await row(run.id)).heartbeatAt!.getTime()).toBeLessThan(5_000);
    expect(controller.signal.aborted).toBe(false);
  });

  it("aborts a cancelled run's controller on the next heartbeat", async () => {
    const run = await queuedRun();
    const a = worker("a");
    const { controller } = (await a.claim(run.id))!;
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, run.id)); // what the web app does
    await a.heartbeat();
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(Stop);
    expect(controller.signal.reason).toMatchObject({ kind: "cancelled" });
  });

  it("aborts a run that another worker took over, as lost", async () => {
    const run = await queuedRun();
    const a = worker("a");
    const { controller } = (await a.claim(run.id))!;
    // Worker a stalls; b's reaper re-queues the run and c picks it up.
    await later("b").reap();
    await worker("c").claim(run.id);
    await a.heartbeat();
    expect(controller.signal.reason).toMatchObject({ kind: "lost" });
    expect((await row(run.id)).workerId).toBe("c");
  });
});

/* gustwork#375: a run its worker lost can come back to that same worker, while it still executes it. */
describe("a run that was given to another execution", () => {
  it.each(["its own claim", "the fair queue"])("in the same worker, through %s: only the second one has it, and the first is stopped", async (through) => {
    const run = await queuedRun();
    const a = worker("a");
    const first = (await a.claim(run.id))!;
    await later("b").reap();
    if (through === "the fair queue") await db.update(runs).set({ status: "running", workerId: "a", heartbeatAt: new Date() }).where(eq(runs.id, run.id));
    const second = (await a.claim(run.id, { claimed: through === "the fair queue" }))!;

    expect(first.controller.signal.reason).toMatchObject({ kind: "lost" });
    expect(first.lost()).toBe(true);
    await expect(first.confirm()).rejects.toMatchObject({ kind: "lost" });
    // Whatever the first still tries to write doesn't reach the row.
    expect(await db.update(runs).set({ error: "x" }).where(first.mine).returning({ id: runs.id })).toEqual([]);
    expect(await first.finish({ status: "failed", error: "x" })).toBe(false);
    await first.handOff();
    first.release();
    await expect(first.confirm()).rejects.toMatchObject({ kind: "lost" });
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: "a", error: null, resumes: 1 });
    expect((await row(run.id)).heartbeatAt!.getTime()).toBeGreaterThan(Date.now() - 5_000);

    // The end of the first takes nothing from the second.
    await a.heartbeat();
    expect(a.active.has(run.id)).toBe(true);
    expect(second.controller.signal.aborted).toBe(false);
    await second.confirm();
    expect(await second.finish({ status: "succeeded" })).toBe(true);
    second.release();
    expect(await row(run.id)).toMatchObject({ status: "succeeded", finishedAt: expect.any(Date) });
    expect(a.active.size).toBe(0);
  });

  it("in another worker: the first asks before it writes, once its last heartbeat is too old to go by", async () => {
    const run = await queuedRun();
    let time = Date.now();
    const a = worker("a", { now: () => time });
    const claimed = (await a.claim(run.id))!;
    time += CONFIRMED_MS;
    // Still its own: asking is a heartbeat too.
    await claimed.confirm();
    expect((await row(run.id)).heartbeatAt).toEqual(new Date(time));
    await worker("b", { now: () => time + STALE_MS + 1 }).reap();
    await worker("c").claim(run.id);
    time += CONFIRMED_MS;
    await expect(claimed.confirm()).rejects.toMatchObject({ kind: "lost" });
    expect(claimed.controller.signal.reason).toMatchObject({ kind: "lost" });
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: "c" });
  });

  it("is not what a heartbeat reports that finds the run just finished", async () => {
    const run = await queuedRun();
    const a = worker("a");
    const { controller, finish } = (await a.claim(run.id))!;
    const [done] = await Promise.all([finish({ status: "succeeded" }), a.heartbeat()]);
    expect(done).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });
});

/* gustwork#370: while Postgres is away nobody can write a heartbeat, so afterwards every one of them is old. */
describe("after Postgres was away", () => {
  it("a run goes on: a heartbeat that failed doesn't stop it", async () => {
    const run = await queuedRun();
    const postgres = { away: false };
    const a = worker("a", { db: goesAway(db, postgres) });
    const { controller } = (await a.claim(run.id))!;
    postgres.away = true;
    await expect(a.heartbeat()).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(controller.signal.aborted).toBe(false);
    postgres.away = false;
    await a.heartbeat();
    expect(controller.signal.aborted).toBe(false);
  });

  it("the reaper leaves the runs it holds itself alone", async () => {
    const run = await queuedRun();
    const a = later("a");
    const { controller } = (await a.claim(run.id))!;
    await db.update(runs).set({ heartbeatAt: new Date(Date.now() - 2 * STALE_MS) }).where(eq(runs.id, run.id));
    await a.reap();
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: "a", resumes: 0 });
    expect(a.enqueued).toEqual([]);
    expect(controller.signal.aborted).toBe(false);
  });

  it.each(["the runs", "the organizations"])("the reaper gives other workers time to heartbeat again, also when the outage kept it from listing %s", async (listing) => {
    const [living, handedOff] = [await queuedRun(), await queuedRun()];
    await worker("a").claim(living.id);
    await (await worker("a").claim(handedOff.id))!.handOff();
    const postgres = { away: true };
    let time = Date.now() + STALE_MS + 1_000;
    const b = worker("b", { db: goesAway(db, postgres), now: () => time, boxes: [{ id: "box-living", runId: living.id }] });
    const each = async (one: () => Promise<void>) => {
      if (listing === "the organizations" && postgres.away) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      await one();
    };
    await expect(b.reap(each)).rejects.toMatchObject({ code: "ECONNREFUSED" });

    // Postgres is back, and this worker is the first to see it.
    postgres.away = false;
    time += 1_000;
    await b.reap(each);
    expect(b.enqueued).toEqual([handedOff.id]);
    expect(b.removed).toEqual([]);
    expect(await row(living.id)).toMatchObject({ status: "running", workerId: "a" });

    // The other one never came back.
    time += STALE_MS;
    await b.reap(each);
    expect(b.enqueued).toEqual([handedOff.id, living.id]);
    expect(b.removed).toEqual(["box-living"]);
  });
});

describe("reaper", () => {
  it("leaves runs with a fresh heartbeat alone", async () => {
    const run = await queuedRun();
    await worker("a").claim(run.id);
    const b = worker("b");
    await b.reap();
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: "a" });
    expect(b.enqueued).toEqual([]);
  });

  it("re-queues a stale run exactly once when two reapers race", async () => {
    const run = await queuedRun();
    await worker("a").claim(run.id);
    const [b, c] = [later("b"), later("c")];
    await Promise.all([b.reap(), c.reap()]);
    expect([...b.enqueued, ...c.enqueued]).toEqual([run.id]);
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 1, workerId: null, heartbeatAt: null });
    expect(await events(run.id)).toEqual([{ type: "log", step: "worker", message: expect.stringContaining("crash or restart") }]);
  });

  it("does not count a shutdown hand-off as a resume", async () => {
    const run = await queuedRun({ resumes: 1 });
    const a = worker("a");
    const { controller, handOff } = (await a.claim(run.id))!;
    a.stopAll();
    expect(controller.signal.reason).toMatchObject({ kind: "shutdown" });
    await handOff();
    expect((await row(run.id)).heartbeatAt).toEqual(HANDED_OFF);
    // No waiting for the heartbeat to go stale: the next reaper takes it right away.
    const b = worker("b");
    await b.reap();
    expect(b.enqueued).toEqual([run.id]);
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 1 });
    expect(await events(run.id)).toEqual([{ type: "log", step: "worker", message: expect.stringContaining("shut down") }]);
  });

  it("tells nobody about a run it resumes", async () => {
    const run = await queuedRun();
    await worker("a").claim(run.id);
    const b = later("b");
    await b.reap();
    expect(b.enqueued).toEqual([run.id]);
    expect(b.failed).toEqual([]);
  });

  it("counts a crash as a resume", async () => {
    const run = await queuedRun({ resumes: 1 });
    await worker("a").claim(run.id);
    await later("b").reap();
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 2 });
  });

  it("resumes a handed-off run even when it used up its crash resumes", async () => {
    const run = await queuedRun({ resumes: MAX_RESUMES });
    await (await worker("a").claim(run.id))!.handOff();
    await worker("b").reap();
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: MAX_RESUMES });
  });

  it("fails a crashed run that used up its resumes", async () => {
    const run = await queuedRun({ resumes: MAX_RESUMES });
    await worker("a").claim(run.id);
    await later("b").reap();
    expect(await row(run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("Not retrying again"), finishedAt: expect.any(Date) });
  });

  it("fails a run that is not safe to resume, with the reason in the run, a run event and a session message", async () => {
    // Interrupted while opening its pull request.
    const run = await queuedRun({ checkpoint: checkpoint("provision", "clone", "implement", "push") });
    await worker("a").claim(run.id);
    const b = later("b");
    await b.reap();
    const failed = await row(run.id);
    expect(failed).toMatchObject({ status: "failed", finishedAt: expect.any(Date) });
    expect(failed.error).toContain('during step "pr"');
    expect(b.enqueued).toEqual([]);
    // Whoever started it is told, like any other blocked run.
    expect(b.failed).toEqual([{ runId: run.id, reason: failed.error }]);
    expect(await events(run.id)).toEqual([{ type: "needs_human", reason: failed.error }]);
    const msgs = await db.select().from(messages).where(eq(messages.sessionId, sessionId));
    expect(msgs).toEqual([expect.objectContaining({ role: "assistant", runId: run.id, content: `Run failed: ${failed.error}` })]);
  });

  it("keeps the agent work saved for a resumed run, and drops the row of a failed one that has nothing in it", async () => {
    const resumed = await queuedRun({ checkpoint: checkpoint("provision", "clone") });
    const dead = await queuedRun({ checkpoint: checkpoint("provision", "clone", "implement", "push") });
    for (const run of [resumed, dead]) {
      await worker("a").claim(run.id);
      await db.insert(runWip).values({ runId: run.id, step: "implement", anchor: "a".repeat(40), patch: "" });
    }
    await later("b").reap();
    expect((await row(resumed.id)).status).toBe("queued");
    const left = await db.select({ runId: runWip.runId }).from(runWip);
    expect(left).toContainEqual({ runId: resumed.id });
    expect(left).not.toContainEqual({ runId: dead.id });
  });

  it("leaves the agent work of a run it fails to the next run on the branch, says so, and drops it a week later (gustwork#372)", async () => {
    const run = await queuedRun({ resumes: MAX_RESUMES, branch: "gustwork/my-plan" });
    await worker("a").claim(run.id);
    await db.insert(runWip).values({ runId: run.id, step: "implement", anchor: "a".repeat(40), patch: "cGF0Y2g=" });
    const b = later("b");
    await b.reap();
    const failed = await row(run.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("Not retrying again");
    expect(failed.error).toContain(`Gustwork keeps a copy of the agent's work for ${KEEP_UNPUSHED_DAYS} days.`);
    expect(b.failed).toEqual([{ runId: run.id, reason: failed.error }]);
    expect(await db.select({ runId: runWip.runId }).from(runWip)).toEqual([{ runId: run.id }]);
    const days = (n: number) => worker("c", { now: () => Date.now() + n * 86_400_000 });
    await days(KEEP_UNPUSHED_DAYS - 1).reap();
    expect(await db.select({ runId: runWip.runId }).from(runWip)).toEqual([{ runId: run.id }]);
    await days(KEEP_UNPUSHED_DAYS + 1).reap();
    expect(await db.select().from(runWip)).toEqual([]);
  });

  it("promises and keeps no copy for a run without a branch, such as a plan: no later run could start from it", async () => {
    const run = await queuedRun({ resumes: MAX_RESUMES });
    await worker("a").claim(run.id);
    await db.insert(runWip).values({ runId: run.id, step: "implement", anchor: "a".repeat(40), patch: "cGF0Y2g=" });
    await later("b").reap();
    const failed = await row(run.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toContain("keeps a copy");
    expect(await db.select().from(runWip)).toEqual([]);
  });

  it("drops the agent work saved for a run that ended without a worker, such as one cancelled in the queue", async () => {
    const waiting = await queuedRun();
    const cancelled = await queuedRun();
    for (const run of [waiting, cancelled]) await db.insert(runWip).values({ runId: run.id, step: "implement", anchor: "a".repeat(40), patch: "" });
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, cancelled.id));
    await later("b").reap();
    const left = await db.select({ runId: runWip.runId }).from(runWip);
    expect(left).toContainEqual({ runId: waiting.id });
    expect(left).not.toContainEqual({ runId: cancelled.id });
  });

  it("fails a stale run exactly once when two reapers race", async () => {
    const run = await queuedRun({ checkpoint: checkpoint("provision", "clone", "implement", "push") });
    await worker("a").claim(run.id);
    const [b, c] = [later("b"), later("c")];
    await Promise.all([b.reap(), c.reap()]);
    expect(await events(run.id)).toHaveLength(1);
    expect([...b.failed, ...c.failed]).toHaveLength(1);
    expect(await db.select().from(messages).where(eq(messages.sessionId, sessionId))).toHaveLength(1);
  });

  it("fails a run started before workers recorded progress", async () => {
    const run = await queuedRun({ status: "running", startedAt: new Date(Date.now() - 2 * STALE_MS) });
    await worker("b").reap();
    expect(await row(run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("too old to resume") });
  });

  it("fails the run when it can't be put back on the queue", async () => {
    const run = await queuedRun();
    await worker("a").claim(run.id);
    const b = later("b", { enqueue: async () => Promise.reject(new Error("queue is down")) });
    await b.reap();
    expect(await row(run.id)).toMatchObject({ status: "failed", error: expect.stringContaining("queue is down") });
    expect(b.failed).toEqual([{ runId: run.id, reason: expect.stringContaining("queue is down") }]);
  });

  it("removes sandboxes whose run is no longer running anywhere", async () => {
    const live = await queuedRun();
    const mineRun = await queuedRun();
    const gone = await queuedRun();
    const a = worker("a");
    await a.claim(live.id);
    const b = worker("b", {
      boxes: [
        { id: "box-live", runId: live.id },
        { id: "box-mine", runId: mineRun.id },
        { id: "box-gone", runId: gone.id },
        { id: "box-unlabelled" },
        { id: "box-odd", runId: "not-a-run" },
        { id: "box-idle", idleSince: Date.now() - 60_000 },
        { id: "box-abandoned", idleSince: Date.now() - ORPHAN_IDLE_MS - 1 },
      ],
    });
    await b.claim(mineRun.id);
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, gone.id));
    await b.reap();
    expect(b.removed).toEqual(["box-abandoned", "box-gone"]);
  });

  it("removes the idle sandboxes of a worker that is gone long before their age says so (gustwork#374)", async () => {
    const ago = (minutes: number) => Date.now() - minutes * 60_000;
    const reported = { capabilities: { provider: "docker" } as never, concurrency: 1 };
    await db.insert(sandboxWorkers).values([
      { workerId: "host:2:11112222", ...reported, seenAt: new Date(ago(9)) },
      { workerId: "host:3:deadbeef", ...reported, seenAt: new Date(ago(11)) },
    ]);
    try {
      const w = worker("host:1:0a1b2c3d", {
        boxes: [
          { id: "mine", worker: "0a1b2c3d", idleSince: ago(60) },
          { id: "of one that runs", worker: "11112222", idleSince: ago(60) },
          { id: "of one that is silent", worker: "deadbeef", idleSince: ago(60) },
          { id: "of one that stopped", worker: "99999999", idleSince: ago(60) },
          // Its worker may not have reported itself yet.
          { id: "of one that just started", worker: "77777777", idleSince: ago(1) },
          { id: "of nobody in particular", idleSince: ago(60) },
          { id: "of one that runs, and far too old", worker: "11112222", idleSince: Date.now() - ORPHAN_IDLE_MS - 1 },
        ],
      });
      await w.reap();
      expect(w.removed).toEqual(["of one that is silent", "of one that stopped", "of one that runs, and far too old"]);
    } finally {
      await db.delete(sandboxWorkers);
    }
  });
});

/*
 * HALL-32: while a person has taken the sandbox over, the run is "taken_over". The worker
 * still holds it and its sandbox, so everything above must treat it like a running run.
 */
describe("a taken-over run", () => {
  const takenOver = async (w: ReturnType<typeof worker>) => {
    const run = await queuedRun();
    const claimed = (await w.claim(run.id))!;
    await db.update(runs).set({ status: "taken_over", sandboxId: "box-1", sandboxEndpoints: { terminal: "ws://a:3200" } }).where(eq(runs.id, run.id));
    const [t] = await db.insert(takeovers).values({ runId: run.id, userName: "Max", startedAt: new Date() }).returning();
    return { run, claimed, controller: claimed.controller, takeoverId: t!.id };
  };

  it("keeps heartbeating, and is not aborted as lost", async () => {
    const a = worker("a");
    const { run, controller } = await takenOver(a);
    await db.update(runs).set({ heartbeatAt: new Date(Date.now() - 20_000) }).where(eq(runs.id, run.id));
    await a.heartbeat();
    expect(controller.signal.aborted).toBe(false);
    expect(Date.now() - (await row(run.id)).heartbeatAt!.getTime()).toBeLessThan(5_000);
  });

  it("is left alone by the reaper, and so is its sandbox, while its worker heartbeats", async () => {
    const a = worker("a");
    const { run } = await takenOver(a);
    const b = worker("b", { boxes: [{ id: "box-1", runId: run.id }] });
    await b.reap();
    expect((await row(run.id)).status).toBe("taken_over");
    expect(b.removed).toEqual([]);
    expect(b.enqueued).toEqual([]);
  });

  it("is still the worker's own row: results are written to it", async () => {
    const { run, claimed } = await takenOver(worker("a"));
    const [updated] = await db.update(runs).set({ error: "x" }).where(claimed.mine).returning({ id: runs.id });
    expect(updated?.id).toBe(run.id);
  });

  it("is stopped when it is cancelled", async () => {
    const a = worker("a");
    const { run, controller } = await takenOver(a);
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, run.id));
    await a.heartbeat();
    expect(controller.signal.aborted).toBe(true);
    expect((controller.signal.reason as Stop).kind).toBe("cancelled");
  });

  it("is re-queued when its worker dies: the take-over ends and the dead sandbox is no longer offered", async () => {
    const a = worker("a");
    const { run, takeoverId } = await takenOver(a);
    const b = later("b", { boxes: [{ id: "box-1", runId: run.id }] });
    await b.reap();
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 1, workerId: null, sandboxId: null, sandboxEndpoints: null });
    expect(b.enqueued).toEqual([run.id]);
    expect(b.removed).toEqual(["box-1"]);
    const [t] = await db.select().from(takeovers).where(eq(takeovers.id, takeoverId));
    expect(t).toMatchObject({ endedAt: expect.any(Date), handedBackAt: expect.any(Date) });
    expect(JSON.stringify(await events(run.id))).toContain("Whoever had taken the run over lost the sandbox");
    // The next attempt can be taken over again.
    await expect(db.insert(takeovers).values({ runId: run.id, userName: "Ana" })).resolves.toBeDefined();
  });

  it("is handed off on shutdown like a running run", async () => {
    const { run, claimed } = await takenOver(worker("a"));
    await claimed.handOff();
    expect((await row(run.id)).heartbeatAt).toEqual(HANDED_OFF);
    await worker("b").reap();
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 0 });
  });
});

describe("a finished run's kept sandbox", () => {
  it("is left alone until its time is up, then removed", async () => {
    const run = await queuedRun({ status: "needs_human", finishedAt: new Date(), sandboxId: "box-1", sandboxExpiresAt: new Date(Date.now() + 60_000) });
    const boxes = [{ id: "box-1", runId: run.id }];
    const now = worker("b", { boxes });
    await now.reap();
    expect(now.removed).toEqual([]);
    const afterwards = worker("c", { boxes, now: () => Date.now() + 61_000 });
    await afterwards.reap();
    expect(afterwards.removed).toEqual(["box-1"]);
  });
});
