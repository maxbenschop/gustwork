import { parseBlueprint, type RunEvent, type Sandbox } from "@gustwork/core";
import { contextDb, explicitOrganization, modelCalls, organizations, providers, runEvents, runs, sessions, withOrganization, workspaces } from "@gustwork/db";
import { migratedPglite, pgliteSystemDb } from "@gustwork/db/testing";
import { servePglite } from "@gustwork/db/testing-server";
import type { CallRecord, GrantOptions } from "@gustwork/gateway";
import { createLogger, gustworkMetrics } from "@gustwork/telemetry";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSandboxes } from "../src/attach";
import { budgets } from "../src/budgets";
import { durableRuns, STALE_MS } from "../src/durable";
import { executor, type ExecutorDeps } from "../src/execute";
import { modelAccessor } from "../src/model-access";
import { runChecks } from "../src/run-checks";

/*
 * Whole runs while Postgres goes away (gustwork#370), and while a run is given to a second execution
 * (gustwork#375): the worker's real `execute`, heartbeat, reaper and live sandboxes, over connections
 * a test can drop (@gustwork/db/testing-server). The sandbox and the code host are stand-ins.
 */

vi.spyOn(console, "warn").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const pg = await migratedPglite();
const system = pgliteSystemDb(pg);
const orgId = (await system.insert(organizations).values({ name: "Acme" }).returning())[0]!.id;
const server = await servePglite(pg);
process.env.DATABASE_URL = server.url;
const db = contextDb(async () => explicitOrganization() ?? orgId);
afterAll(() => server.close());

const blueprint = parseBlueprint(`
name: steps
use: implement
steps:
  - { id: provision, kind: provision }
  - { id: one, kind: run, cmd: "do one" }
  - { id: two, kind: run, cmd: "do two" }
  - { id: three, kind: run, cmd: "do three" }
  - { id: four, kind: run, cmd: "do four" }
`);
const blueprints = new Map([[blueprint.name, blueprint]]);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let workspaceId: string;
beforeEach(async () => {
  await system.execute(sql`truncate workspaces cascade`);
  workspaceId = (await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api", baseBranch: "main" }).returning())[0]!.id;
});

async function queued() {
  const [session] = await system.insert(sessions).values({ organizationId: orgId, workspaceId, title: "Steps" }).returning();
  const [run] = await system
    .insert(runs)
    .values({ organizationId: orgId, workspaceId, sessionId: session!.id, blueprint: "steps", model: "m", harness: "native", status: "queued", branch: "gustwork/steps-1" })
    .returning();
  return run!;
}
const row = async (id: string) => (await system.select().from(runs).where(eq(runs.id, id)))[0]!;
const events = async (id: string) => (await system.select().from(runEvents).where(eq(runEvents.runId, id)).orderBy(asc(runEvents.id))).map((e) => e.event as RunEvent);

/** A worker with the real parts; `during` runs inside each command a sandbox is given. */
function worker(during: (command: string, box: { id: string }) => Promise<void> = async () => {}) {
  const boxes: { id: string; commands: string[]; removed: boolean }[] = [];
  const grants: { remote: () => Promise<unknown> }[] = [];
  const blocked: ((to: { host: string; port: number }) => void)[] = [];
  const notified: (string | undefined)[] = [];
  const durable = durableRuns({ db, workerId: "w1", blueprints, enqueue: async () => {}, sandboxes: { list: async () => [], remove: async () => {} }, log: () => {} });
  const live = new LiveSandboxes(db, { endpoints: { terminal: "ws://worker:3200" }, lingerMs: 60_000 });
  const box = (): Sandbox => {
    const state = { id: `box-${boxes.length + 1}`, commands: [] as string[], removed: false };
    boxes.push(state);
    return {
      id: state.id,
      exec: async (command) => {
        state.commands.push(command);
        await during(command, state);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => "",
      writeFile: async () => {},
      destroy: async () => void (state.removed = true),
    };
  };
  const { execute } = executor({
    db,
    log: createLogger({ service: "worker-test", write: () => {} }),
    metrics: gustworkMetrics(),
    blueprints,
    durable,
    live,
    hosts: { refresh: async () => {}, forgeFor: () => ({ kind: "github", ciStatus: async () => ({}), findPullRequest: async () => undefined, gitRemote: async () => ({ url: "https://git.test/acme/api.git" }) }), hostOf: () => "github" },
    pools: { warm: { claim: async () => box() }, target: () => ({ image: "img", environmentName: "default" }), imageRefusal: () => null, sandboxOrigin: () => ({ url: "http://git" }), noEnvironmentHosts: new Map() },
    egress: { proxy: { lease: (o: { onBlocked: (to: { host: string; port: number }) => void }) => (blocked.push(o.onBlocked), { token: "lease", url: () => "http://proxy", release: () => {} }) }, host: "proxy", port: 1 },
    git: { grant: (_token: string, access: { remote: () => Promise<unknown> }) => (grants.push(access), () => {}) },
    open: true,
    globalAllow: [],
    defaultSandboxRate: undefined,
    checks: { runAccess: async () => ({ teams: [], subject: [] }), runGuest: async () => null },
    budgets: {},
    models: {},
    toolGateway: () => undefined,
    output: { save: async () => undefined },
    issues: { move: async () => {}, sessionIssue: async () => undefined, report: async () => {} },
    handoffs: { shortPathHandOff: async () => null, continueChange: async () => {} },
    notifications: { notifySlack: async () => {}, recordRun: async (_tx: unknown, _run: unknown, i: { latest?: string }) => (notified.push(i.latest), []), send: async () => {}, baseUrl: async () => "http://x" },
    engine: { prompts: async (p: string) => p, clock: { sleep: pause, now: () => Date.now() } },
    isPreset: () => false,
    enqueueRun: async () => {},
    wakeRunQueue: async () => {},
  } as unknown as ExecutorDeps);
  return { execute: (runId: string) => withOrganization(orgId, () => execute(runId)), durable, boxes, grants, blocked, notified };
}

describe("a run while Postgres restarts", () => {
  it("only waits: it succeeds, with every event stored once and in order", async () => {
    const calm = await queued();
    await worker().execute(calm.id);
    expect(await row(calm.id)).toMatchObject({ status: "succeeded", error: null });

    const run = await queued();
    const hosts = Array.from({ length: 12 }, (_, n) => `host-${n}.test`);
    let stopped!: () => void;
    // The proxy reports what it blocked from outside the run, here in the middle of the outage.
    void new Promise<void>((r) => (stopped = r)).then(() => hosts.forEach((host) => w.blocked[0]!({ host, port: 443 })));
    const w = worker(async (command) => {
      if (command === "do two") {
        await server.stop();
        setTimeout(() => void server.start(), 1_000);
        stopped();
      }
      await pause(10);
    });
    const beats = { ok: 0, failed: 0 };
    const heart = setInterval(() => void w.durable.heartbeat().then(() => beats.ok++, () => beats.failed++), 40);
    await w.execute(run.id);
    clearInterval(heart);
    expect(await row(run.id)).toMatchObject({ status: "succeeded", error: null, resumes: 0 });
    expect(beats.failed).toBeGreaterThan(0);
    const stored = await events(run.id);
    expect(stored.flatMap((e) => (e.type === "egress.blocked" ? [e.host] : []))).toEqual(hosts);
    expect(stored.filter((e) => e.type !== "egress.blocked")).toEqual(await events(calm.id));
    expect(w.notified).toEqual(["Run finished"]);
    expect(w.durable.active.size).toBe(0);
  });
});

describe("a model call of a run while Postgres restarts", () => {
  it("is still checked against the budgets and recorded, once", async () => {
    const run = await queued();
    const [provider] = await system.insert(providers).values({ organizationId: orgId, name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] }).returning();
    const [ws] = await system.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    const grants: GrantOptions[] = [];
    const { forRun } = modelAccessor({
      db,
      gateway: { grant: (o: GrantOptions) => (grants.push(o), { key: "gw-key-0123456789", access: () => ({}), exceeded: () => undefined, setPhase: () => {}, revoke: () => {} }) } as never,
      http: {} as never,
      egress: { host: "proxy", port: 1 },
      installCaps: { tokens: 1_000_000, usd: 50 },
      budgets: budgets({ db, notifications: {} as never }),
      checks: runChecks(db),
      metrics: gustworkMetrics(),
      log: createLogger({ service: "worker-test", write: () => {} }),
    });
    await withOrganization(orgId, () => forRun({ ...run, providerId: provider!.id }, ws!, async () => {}));
    // The gateway calls these two outside the run, while the agent waits for its answer.
    const { preflight, record, routes } = grants[0]!;
    await server.stop();
    setTimeout(() => void server.start(), 500);
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const [refused] = await Promise.all([
      preflight!(routes[0]!),
      record({ runId: run.id, userId: null, providerId: provider!.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, usage, costUsd: null, latencyMs: 1, attempt: 1, fallback: false } as CallRecord),
    ]);
    expect(refused).toBeUndefined();
    expect(await system.select({ runId: modelCalls.runId, inputTokens: modelCalls.inputTokens }).from(modelCalls)).toEqual([{ runId: run.id, inputTokens: 10 }]);
  });
});

describe("a run that this worker is given a second time", () => {
  it("is carried on by the second execution only: the first can't push, post or write any more", async () => {
    const run = await queued();
    let reached!: () => void;
    let goOn!: () => void;
    const inTwo = new Promise<void>((r) => (reached = r));
    const released = new Promise<void>((r) => (goOn = r));
    const w = worker(async (command, box) => {
      if (command !== "do two" || box.id !== "box-1") return;
      reached();
      await released;
    });
    const first = w.execute(run.id);
    await inTwo;
    // This worker stalled for longer than a heartbeat may be old, so another one's reaper took the run away.
    const reaper = durableRuns({ db: system, workerId: "w2", blueprints, enqueue: async () => {}, sandboxes: { list: async () => [], remove: async () => {} }, log: () => {}, now: () => Date.now() + STALE_MS + 1_000 });
    await reaper.reap();
    expect(await row(run.id)).toMatchObject({ status: "queued", resumes: 1 });

    const second = w.execute(run.id);
    await expect.poll(() => w.boxes.length).toBe(2);
    // The git gateway asks for the remote before each push, as the engine asks the code host for everything else.
    await expect(w.grants[0]!.remote()).rejects.toMatchObject({ kind: "lost" });
    await expect(w.grants[1]!.remote()).resolves.toMatchObject({ url: expect.any(String) });
    await second;
    expect(await row(run.id)).toMatchObject({ status: "succeeded", error: null });
    const stored = await events(run.id);

    goOn();
    await first;
    expect(w.boxes[0]).toMatchObject({ removed: true });
    expect(w.boxes[0]!.commands).not.toContain("do three");
    expect(w.boxes[1]!.commands.filter((c) => c.startsWith("do "))).toEqual(["do one", "do two", "do three", "do four"]);
    expect(await events(run.id)).toEqual(stored);
    expect(await row(run.id)).toMatchObject({ status: "succeeded", error: null });
    expect(w.notified).toEqual(["Run finished"]);
    expect(w.durable.active.size).toBe(0);
  });
});
