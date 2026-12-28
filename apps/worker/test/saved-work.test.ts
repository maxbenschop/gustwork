import { KEEP_UNPUSHED_DAYS, parseBlueprint, type Forge, type RunEvent, type Sandbox } from "@gustwork/core";
import { runEvents, runs, runWip, withOrganization, workspaces } from "@gustwork/db";
import { createLogger, gustworkMetrics } from "@gustwork/telemetry";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { durableRuns, STALE_MS, Stop } from "../src/durable";
import { executor, type ExecutorDeps } from "../src/execute";
import { savedWork } from "../src/saved-work";
import { scopedTestDb } from "./scoped-db";

/* Agent work that never got pushed (gustwork#372): which run starts from it, and how long it stays. */

const { db, system, orgId, close } = await scopedTestDb();
afterAll(close);

const blueprint = parseBlueprint(`
name: build
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: implement, kind: agent, prompt: "Do it" }
  - { id: push, kind: push }
`);
const branch = "gustwork/my-plan";
const DAY = 86_400_000;

let wsId: string;
beforeEach(async () => {
  await system.execute(sql`truncate workspaces cascade`);
  const [ws] = await system.insert(workspaces).values({ organizationId: orgId, name: "API", repo: "acme/api", baseBranch: "main" }).returning();
  wsId = ws!.id;
});

const addRun = async (values: Partial<typeof runs.$inferInsert> = {}) =>
  (await system.insert(runs).values({ organizationId: orgId, workspaceId: wsId, blueprint: "build", model: "m", harness: "custom:agent", status: "queued", branch, ...values }).returning())[0]!;
const keep = (runId: string, values: Partial<typeof runWip.$inferInsert> = {}) => system.insert(runWip).values({ organizationId: orgId, runId, step: "implement", anchor: "a".repeat(40), patch: "cGF0Y2g=", ...values });
const kept = async () => (await system.select({ runId: runWip.runId }).from(runWip)).map((r) => r.runId);
const row = async (id: string) => (await system.select().from(runs).where(eq(runs.id, id)))[0]!;
const same = async () => true;

describe("savedWork", () => {
  it("hands the work of the last run that ended on the branch to the next one, once, with how that run ended", async () => {
    const old = await addRun({ status: "failed", error: "older", finishedAt: new Date(Date.now() - DAY) });
    await keep(old.id, { savedAt: new Date(Date.now() - DAY), patch: "b2xk" });
    const last = await addRun({ status: "needs_human", error: "Push blocked: a secret", finishedAt: new Date() });
    await keep(last.id, { final: true, savedAt: new Date(Date.now() - 1000) });

    const next = await addRun();
    expect(await savedWork(db, next, blueprint, same)).toEqual({ step: "implement", final: true, anchor: "a".repeat(40), patch: "cGF0Y2g=", why: "Push blocked: a secret" });
    expect((await kept()).sort()).toEqual([old.id, next.id].sort());
    // Its worker stopped before the work was put back: the next attempt still knows it isn't its own.
    expect(await savedWork(db, next, blueprint, same)).toMatchObject({ patch: "cGF0Y2g=", why: "Push blocked: a secret" });
    // What it saves from then on is.
    await system.update(runWip).set({ savedAt: new Date(Date.now() + 1000) }).where(eq(runWip.runId, next.id));
    expect(await savedWork(db, next, blueprint, same)).not.toHaveProperty("why");
  });

  it("leaves it where it is for a run on another branch, in another workspace, without that step, or under other push rules", async () => {
    const left = await addRun({ status: "failed" });
    await keep(left.id);
    const [other] = await system.insert(workspaces).values({ organizationId: orgId, name: "Web", repo: "acme/web", baseBranch: "main" }).returning();
    const review = parseBlueprint(`{ name: r, use: implement, steps: [{ id: checkout, kind: clone }, { id: review, kind: agent, prompt: x }] }`);
    expect(await savedWork(db, await addRun({ branch: "gustwork/other" }), blueprint, same)).toBeUndefined();
    expect(await savedWork(db, await addRun({ branch: null }), blueprint, same)).toBeUndefined();
    expect(await savedWork(db, await addRun({ workspaceId: other!.id }), blueprint, same)).toBeUndefined();
    expect(await savedWork(db, await addRun(), review, same)).toBeUndefined();
    expect(await savedWork(db, await addRun(), blueprint, async (by) => by.id !== left.id)).toBeUndefined();
    expect(await kept()).toEqual([left.id]);
  });

  it("starts from nothing after a run that was cancelled or pushed everything, or once the copy is too old", async () => {
    await keep((await addRun({ status: "cancelled" })).id);
    await keep((await addRun({ status: "failed" })).id, { patch: "" });
    await keep((await addRun({ status: "failed" })).id, { savedAt: new Date(Date.now() - (KEEP_UNPUSHED_DAYS + 1) * DAY) });
    expect(await savedWork(db, await addRun(), blueprint, same)).toBeUndefined();
  });
});

describe("a run that can't push", () => {
  /** Executes a run in a sandbox that answers git as a clone would. `agent` is what happens while the agent works; `push` is how the code host answers. */
  async function execute(runId: string, o: { agent?: (stop: (s: Stop) => void, stall: (ms: number) => void) => unknown; push?: { exitCode: number; stderr: string }; guestOf?: (runId: string) => unknown }) {
    const commands: string[] = [];
    let stalled = 0;
    const durable = durableRuns({ db, workerId: "w1", blueprints: new Map([[blueprint.name, blueprint]]), enqueue: async () => {}, sandboxes: { list: async () => [], remove: async () => {} }, now: () => Date.now() + stalled });
    const said = (stdout = "", exitCode = 0, stderr = "") => ({ exitCode, stdout, stderr });
    const sandbox = {
      id: "box-of-the-test",
      exec: async (cmd: string) => {
        commands.push(cmd);
        if (cmd.startsWith("git push")) return said("", o.push?.exitCode ?? 0, o.push?.stderr);
        if (cmd === "git rev-parse HEAD") return said(`${"a".repeat(40)}\n`);
        if (cmd.includes("git write-tree")) return said(`${"b".repeat(40)}\n`);
        if (cmd.includes("git diff --binary")) return said("cGF0Y2g=");
        if (cmd === "git diff --cached --quiet") return said("", 1);
        if (cmd.startsWith("git ls-remote")) return said("", 2);
        if (/^(agent|.*\bagent\b.*prompt)/.test(cmd)) await o.agent?.((s) => durable.active.get(runId)?.controller.abort(s), (ms) => (stalled = ms));
        return said();
      },
      readFile: async () => "",
      writeFile: async () => {},
      destroy: async () => {},
    } as Sandbox;
    const deps = {
      db,
      log: createLogger({ service: "worker-test" }),
      metrics: gustworkMetrics(),
      blueprints: new Map([[blueprint.name, blueprint]]),
      durable,
      hosts: { refresh: async () => {}, forgeFor: () => ({ kind: "github", ciStatus: async () => ({ status: "pending", failures: [] }), findPullRequest: async () => undefined }) as unknown as Forge, hostOf: () => "github" },
      pools: {
        environmentHostsById: new Map(),
        noEnvironmentHosts: new Map(),
        environmentFilesById: new Map(),
        environmentConfigFiles: async () => new Map(),
        target: () => ({ image: "img", environmentName: "default" }),
        imageRefusal: () => null,
        warm: { claim: async () => sandbox },
        sandboxOrigin: () => ({ url: "http://git/acme/api" }),
      } as never,
      egress: { proxy: { lease: () => ({ token: "lease", url: () => "http://lease@proxy:1", release: () => {} }) } as never, host: "proxy", port: 1 },
      git: { grant: () => () => {} } as never,
      open: true,
      globalAllow: [],
      defaultSandboxRate: undefined,
      live: { begin: () => ({ provide: (p: unknown) => p, control: undefined, onEvent: async () => {}, end: async () => {} }) } as never,
      checks: { refusal: async () => null, runAccess: async () => ({ teams: [], subject: [] }), runGuest: async (r: { id: string }) => o.guestOf?.(r.id) ?? null, billingOf: async () => ({}) } as never,
      budgets: { gate: async () => null } as never,
      models: { forRun: async () => ({ revoke: () => {}, provider: "p", model: { model: "m", protocol: "anthropic", baseUrl: "http://llm", apiKey: "k" }, chat: {}, setPhase: () => {} }) } as never,
      toolGateway: () => ({}) as never,
      output: { save: async () => undefined, saveStackItem: async () => {} } as never,
      issues: { move: async () => {}, sessionIssue: async () => undefined, report: async () => {} } as never,
      handoffs: { continueChange: async () => {} } as never,
      notifications: { notifySlack: async () => {}, recordRun: async () => [], send: async () => {}, baseUrl: async () => "http://x" } as never,
      engine: { prompts: async (ref: string) => ref, clock: { sleep: () => new Promise(() => {}), now: () => Date.now() } },
      isPreset: () => false,
      enqueueRun: async () => {},
      wakeRunQueue: async () => {},
    } as unknown as ExecutorDeps;
    await withOrganization(orgId, () => executor(deps).execute(runId));
    const events = (await system.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.id))).map((e) => e.event as RunEvent);
    return { commands, logs: events.flatMap((e) => (e.type === "log" ? [e.message] : [])) };
  }
  const REFUSED = { exitCode: 1, stderr: "remote: Contractors may only change apps/web" };

  it("keeps its agent's work for the next run on the branch, which starts from it and clears it with its push", async () => {
    const first = await addRun({ inputs: { plan: "Do it", title: "My plan" } });
    await execute(first.id, { push: REFUSED });
    const ended = await row(first.id);
    expect(ended.status).toBe("failed");
    expect(ended.error).toContain("Contractors may only change apps/web");
    expect(ended.error).toContain(`Gustwork keeps a copy of the agent's work for ${KEEP_UNPUSHED_DAYS} days. Hand off the plan again to start from it.`);
    expect(await kept()).toEqual([first.id]);

    const second = await addRun({ inputs: { plan: "Do it", title: "My plan" } });
    const { commands, logs } = await execute(second.id, {});
    expect((await row(second.id)).error).toBeNull();
    expect((await row(second.id)).status).toBe("succeeded");
    expect(commands.some((c) => c.includes("git apply"))).toBe(true);
    expect(logs.join("\n")).toContain("Started from the work an earlier run left");
    expect(await kept()).toEqual([]);
  });

  it("hands work refused for a guest team's paths only to a run with the same limit", async () => {
    const first = await addRun({ status: "failed", error: "refused" });
    await keep(first.id);
    const contractors = { gone: false, name: "Contractors", paths: ["apps/web"] };
    const free = await execute((await addRun()).id, { guestOf: (id) => (id === first.id ? contractors : null) });
    expect(free.commands.some((c) => c.includes("git apply"))).toBe(false);
    expect(await kept()).toEqual([first.id]);
    const limited = await execute((await addRun()).id, { guestOf: () => contractors });
    expect(limited.commands.some((c) => c.includes("git apply"))).toBe(true);
    expect(await kept()).toEqual([]);
  });

  it("keeps the work of a run stopped at its time limit, and none of a cancelled one", async () => {
    const late = await addRun();
    await execute(late.id, { agent: (stop) => stop(new Stop("time_limit", "Stopped: the run reached its time limit of 12 hours.")) });
    expect((await row(late.id)).status).toBe("failed");
    expect((await row(late.id)).error).toContain("time limit of 12 hours");
    expect((await row(late.id)).error).toContain("Gustwork keeps a copy of the agent's work");
    expect(await kept()).toEqual([late.id]);

    const cancelled = await addRun({ branch: "gustwork/another" });
    await keep(cancelled.id);
    await execute(cancelled.id, { agent: (stop) => stop(new Stop("cancelled", "Cancelled")) });
    expect(await kept()).toEqual([late.id]);
  });

  it("pushes nothing and leaves the saved work alone once another execution has the run (gustwork#375)", async () => {
    const run = await addRun();
    const { commands } = await execute(run.id, {
      agent: async (_stop, stall) => {
        // This worker stalled, and another one took the run over and saved its own agent's work.
        stall(STALE_MS);
        await system.update(runs).set({ workerId: "w2", resumes: 1 }).where(eq(runs.id, run.id));
        await keep(run.id, { patch: "bmV3ZXI=" });
      },
    });
    expect(commands.some((c) => c.startsWith("git push"))).toBe(false);
    expect(await system.select({ runId: runWip.runId, patch: runWip.patch }).from(runWip)).toEqual([{ runId: run.id, patch: "bmV3ZXI=" }]);
    expect(await row(run.id)).toMatchObject({ status: "running", workerId: "w2", error: null });
  });
});
