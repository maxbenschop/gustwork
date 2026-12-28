import { PGlite } from "@electric-sql/pglite";
import { DOCS_SYNC_QUEUE, DOCTOR_QUEUE, EVAL_QUEUE, PR_READY_QUEUE, READINESS_QUEUE, RUN_QUEUE } from "@gustwork/core";
import { queueConnection, ridingOut, runs, workspaces } from "@gustwork/db";
import { servePglite } from "@gustwork/db/testing-server";
import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BRANCH_CLEANUP_QUEUE, INSIGHTS_DIGEST_QUEUE, RETENTION_QUEUE, REVIEW_SYNC_QUEUE, runQueue, STACK_SYNC_QUEUE, startQueues, TEST_MAP_QUEUE, USAGE_QUEUE, type Boss, type QueuesDeps } from "../src/queues";
import { scopedTestDb } from "./scoped-db";

/* Which queues the worker works and when they are scheduled (HALL-151: split out of index.ts). */

const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

/** pg-boss as far as the worker uses it, recording what it was asked. */
function fakeBoss(opts: { ready?: number } = {}) {
  const created: string[] = [];
  const scheduled = new Map<string, string>();
  const unscheduled: string[] = [];
  const worked = new Map<string, (jobs: unknown[]) => Promise<unknown>>();
  const sent: { queue: string; data: unknown; options?: unknown }[] = [];
  const boss = {
    createQueue: async (name: string) => void created.push(name),
    updateQueue: async () => {},
    schedule: async (name: string, cron: string) => void scheduled.set(name, cron),
    unschedule: async (name: string) => void unscheduled.push(name),
    work: async (name: string, a: unknown, b?: unknown) => void worked.set(name, (typeof a === "function" ? a : b) as never),
    send: async (queue: string, data: unknown, options?: unknown) => (sent.push({ queue, data, options }), "job"),
    getQueue: async () => ({ readyCount: opts.ready ?? 0 }),
  } as unknown as Boss;
  return { boss, created, scheduled, unscheduled, worked, sent };
}

function deps(boss: Boss, overrides: Partial<QueuesDeps> = {}): QueuesDeps {
  const unused = async () => {};
  return {
    boss,
    db,
    system: () => system,
    env: {},
    hosted: false,
    concurrency: 2,
    workerId: "w1",
    hosts: {} as never,
    runs: runQueue({ boss, db, system: () => system }),
    execute: unused,
    syncBlueprints: unused,
    codeIndex: { handle: unused, enqueue: async (job) => void (await boss.send("code-index", job)) },
    prSync: { syncStacks: unused, syncReviews: unused, markReady: unused },
    notifications: {} as never,
    evals: {} as never,
    doctor: unused,
    log: { log: () => {}, warn: () => {} },
    ...overrides,
  };
}

describe("startQueues", () => {
  it("works every queue, schedules the timed ones, and asks for a code index sweep at start", async () => {
    const b = fakeBoss();
    await startQueues(deps(b.boss));
    for (const q of [RUN_QUEUE, DOCS_SYNC_QUEUE, STACK_SYNC_QUEUE, REVIEW_SYNC_QUEUE, TEST_MAP_QUEUE, RETENTION_QUEUE, BRANCH_CLEANUP_QUEUE, INSIGHTS_DIGEST_QUEUE, EVAL_QUEUE, READINESS_QUEUE, PR_READY_QUEUE, DOCTOR_QUEUE]) {
      expect([...b.worked.keys()], q).toContain(q);
    }
    expect(Object.fromEntries(b.scheduled)).toMatchObject({
      [STACK_SYNC_QUEUE]: "* * * * *",
      [REVIEW_SYNC_QUEUE]: "* * * * *",
      [TEST_MAP_QUEUE]: "0 3 * * *",
      [RETENTION_QUEUE]: "30 2 * * *",
      [BRANCH_CLEANUP_QUEUE]: "15 3 * * *",
      [INSIGHTS_DIGEST_QUEUE]: "0 7 1 * *",
      [READINESS_QUEUE]: "0 6 * * *",
      [DOCTOR_QUEUE]: "0 * * * *",
    });
    expect(b.sent).toEqual([{ queue: "code-index", data: { discover: true }, options: undefined }]);
    // Self-hosted: no usage metering.
    expect(b.worked.has(USAGE_QUEUE)).toBe(false);
  });

  it('"off" turns a nightly job off, and an operator\'s own time replaces the default', async () => {
    const b = fakeBoss();
    await startQueues(deps(b.boss, { env: { GUSTWORK_TEST_MAP_CRON: "off", GUSTWORK_RETENTION_CRON: "off", GUSTWORK_INSIGHTS_DIGEST: "off", GUSTWORK_BRANCH_CLEANUP_CRON: "0 4 * * *", GUSTWORK_READINESS_CRON: "off", GUSTWORK_DOCS_SYNC_MINUTES: "0" } }));
    expect(b.unscheduled).toEqual(expect.arrayContaining([TEST_MAP_QUEUE, RETENTION_QUEUE, INSIGHTS_DIGEST_QUEUE, DOCS_SYNC_QUEUE]));
    expect(b.scheduled.has(TEST_MAP_QUEUE)).toBe(false);
    expect(b.scheduled.has(READINESS_QUEUE)).toBe(false);
    expect(b.scheduled.get(BRANCH_CLEANUP_QUEUE)).toBe("0 4 * * *");
  });

  it("hosted: meters usage daily", async () => {
    const b = fakeBoss();
    await startQueues(deps(b.boss, { hosted: true }));
    expect(b.scheduled.get(USAGE_QUEUE)).toBe("10 0 * * *");
    expect(b.worked.has(USAGE_QUEUE)).toBe(true);
  });

  it("the stack and review syncs visit every organization, scoped to it", async () => {
    const b = fakeBoss();
    const visited: string[] = [];
    const other = "00000000-0000-4000-8000-000000000002";
    const { explicitOrganization } = await import("@gustwork/db");
    await startQueues(
      deps(b.boss, {
        organizations: async () => [orgId, other],
        prSync: { syncStacks: async () => void visited.push(`stacks ${explicitOrganization()}`), syncReviews: async () => void visited.push(`reviews ${explicitOrganization()}`), markReady: async () => {} },
      }),
    );
    await b.worked.get(STACK_SYNC_QUEUE)!([]);
    await b.worked.get(REVIEW_SYNC_QUEUE)!([]);
    expect(visited).toEqual([`stacks ${orgId}`, `stacks ${other}`, `reviews ${orgId}`, `reviews ${other}`]);
  });
});

describe("runQueue", () => {
  let wsId: string;
  beforeEach(async () => {
    await system.execute(sql`truncate workspaces cascade`);
    const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api" }).returning();
    wsId = ws!.id;
  });

  it("enqueue: one run job", async () => {
    const b = fakeBoss();
    await runQueue({ boss: b.boss, db, system: () => system }).enqueue("r1");
    expect(b.sent).toEqual([{ queue: RUN_QUEUE, data: { runId: "r1" }, options: expect.any(Object) }]);
  });

  it("wake: a job for each queued run a worker could start, unless run jobs are already waiting", async () => {
    const [run] = await system.insert(runs).values({ organizationId: orgId, workspaceId: wsId, blueprint: "implement", model: "m", harness: "native", status: "queued" }).returning();
    const busy = fakeBoss({ ready: 1 });
    await runQueue({ boss: busy.boss, db, system: () => system }).wake();
    expect(busy.sent).toEqual([]);
    const idle = fakeBoss();
    await runQueue({ boss: idle.boss, db, system: () => system }).wake();
    expect(idle.sent).toEqual([{ queue: RUN_QUEUE, data: { runId: run!.id }, options: expect.objectContaining({ singletonKey: `wake:${run!.id}` }) }]);
  });

  it("releaseWaitingHandoffs: nothing to start when no hand-off waits for review capacity", async () => {
    const b = fakeBoss();
    await runQueue({ boss: b.boss, db, system: () => system }).releaseWaitingHandoffs();
    expect(b.sent).toEqual([]);
  });
});

/* gustwork#370, with the real pg-boss: a Postgres that vanished, so that nothing closes the connections to it. */
describe("the job queue on a server that stopped answering", () => {
  // A second and a half for each query: with less, a busy computer fails it before the server has gone silent.
  it("gives the connection up, and the run is put on the queue over another one", { timeout: 30_000 }, async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = await servePglite(await PGlite.create(), { role: null });
    const boss = new PgBoss({ ...queueConnection(server.url, 1500), max: 2, supervise: false, schedule: false });
    const errors: Error[] = [];
    boss.on("error", (e) => errors.push(e));
    await boss.start();
    await boss.createQueue(RUN_QUEUE);
    let ignored = 0;
    server.fault = (statement) => (/insert into/i.test(statement) && ignored++ < 2 ? "silence" : undefined);
    await ridingOut(() => runQueue({ boss, db, system: () => system }).enqueue("r1"));
    expect(ignored).toBe(3);
    expect((await boss.fetch(RUN_QUEUE, { batchSize: 5 })).map((j) => j.data)).toEqual([{ runId: "r1" }]);
    expect(errors).toEqual([]);
    await boss.stop({ graceful: false });
    await server.close();
  });
});
