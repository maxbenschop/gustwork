/**
 * Handing a plan version off again after its run failed (gustwork#372), against the real schema (PGlite):
 * the new run goes on where the last one stopped, instead of starting from zero on a fresh branch.
 * What the engine does with that branch is in packages/core/test/real-git.test.ts.
 */
import { resolveRole } from "@gustwork/core";
import { asc, desc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ provider: "", audits: [] as { data?: Record<string, unknown> }[] }));

vi.mock("server-only", () => ({}));
vi.mock("./db", async () => {
  const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
  return { db: pgliteSystemDb(await migratedPglite()) };
});
vi.mock("./queue", () => ({ enqueueRun: async () => {} }));
vi.mock("./auth", () => ({ enforce: async () => {} }));
vi.mock("./approvals", () => ({ approvalState: async () => ({ rule: { required: 0 }, status: { met: true, required: 0, approvals: 0 } }) }));
vi.mock("./policy", () => ({ runTarget: async () => ({ providerId: state.provider, model: "m", environmentId: null }) }));
vi.mock("./base-branch", () => ({ assertBaseBranch: async () => {} }));
vi.mock("./access", () => ({
  isUuid: () => true,
  assertWorkspace: async (_actor: unknown, id: string) => (await db.select().from(workspaces).where(eq(workspaces.id, id)))[0],
  workspaceOfPlanVersion: async () => workspaceId,
}));
vi.mock("./audit", () => ({
  withAudit: async (_who: unknown, write: (tx: unknown) => Promise<unknown>, event: (r: unknown) => { data?: Record<string, unknown> }) => {
    const result = await db.transaction((tx) => write(tx));
    state.audits.push(event(result));
    return result;
  },
}));

const { messages, organizations, planVersions, plans, providers, pullRequests, runs, runWip, sessions, stackItems, users, workspaces } = await import("@gustwork/db");
const { db } = await import("./db");
const { handOffFor } = await import("./work");
const { sql } = await import("drizzle-orm");

const PLAN = "# Refunds\n\n## PR stack\n\n### PR 1 — Add the table\n- a\n\n### PR 2 — Use it\n- b\n";
const BRANCH = "gustwork/refunds-abc123";

let workspaceId: string;
let sessionId: string;
let version: string;
let ana: Parameters<typeof handOffFor>[0];

beforeEach(async () => {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
  state.audits = [];
  const [o] = await db.insert(organizations).values({ name: "Acme" }).returning();
  const [u] = await db.insert(users).values({ organizationId: o!.id, name: "Ana", email: "ana@acme.com" }).returning();
  ana = { id: u!.id, name: "Ana", email: "ana@acme.com", organizationId: o!.id, role: resolveRole("member"), teams: [], leads: [] } as unknown as typeof ana;
  const [p] = await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] } as typeof providers.$inferInsert).returning();
  state.provider = p!.id;
  const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api", baseBranch: "main" }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Refunds", createdBy: ana.id }).returning();
  sessionId = s!.id;
  const [plan] = await db.insert(plans).values({ sessionId, title: "Refunds" }).returning();
  const [v] = await db.insert(planVersions).values({ planId: plan!.id, version: 1, content: PLAN }).returning();
  version = v!.id;
});

let minute = 0;
/** A run of the plan version that is over, each later than the one before. */
const ran = async (values: Partial<typeof runs.$inferInsert> = {}) =>
  (
    await db
      .insert(runs)
      .values({ workspaceId, sessionId, planVersionId: version, blueprint: "implement-plan", status: "failed", inputs: { base: "main" }, providerId: state.provider, model: "m", harness: "auto", branch: BRANCH, branchPrefix: "gustwork/", createdBy: ana.id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute++)), ...values })
      .returning()
  )[0]!;
const keepsWork = (runId: string) => db.insert(runWip).values({ runId, step: "implement", anchor: "a".repeat(40), patch: "cGF0Y2g=" });
const step = (runId: string, position: number, values: Partial<typeof stackItems.$inferInsert> = {}) =>
  db.insert(stackItems).values({ runId, position, number: position, title: `Step ${position}`, branch: `${BRANCH}/pr-${position}`, ...values });
const pull = (number: number) => ({ prNumber: number, prUrl: `https://github.com/acme/api/pull/${number}` });
const handOff = async (o: { stacked?: boolean; base?: string } = {}) => (await handOffFor(ana, version, { model: "p::m", stacked: false, ...o })).run;
const said = async () => (await db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.createdAt))).at(-1)!.content;

describe("handing a plan off again", { timeout: 60_000 }, () => {
  it("goes on where the failed run stopped, says so, and records it", async () => {
    const failed = await ran();
    const run = await handOff();
    expect(run).toMatchObject({ status: "queued", branch: BRANCH, branchPrefix: "gustwork/", blueprint: "implement-plan" });
    expect(await said()).toBe(`Handed off version 1 to an agent on \`${BRANCH}\`, where the last run stopped.`);
    expect(state.audits[0]!.data).toMatchObject({ branch: BRANCH, continues: failed.id });
  });

  it("goes on with a stack as it stands, also when a retry stopped before its first step", async () => {
    const failed = await ran({ blueprint: "implement-stack" });
    await step(failed.id, 1, { state: "in_review", ...pull(7) });
    await step(failed.id, 2, { state: "failed" });
    const run = await handOff({ stacked: true });
    expect(run.branch).toBe(BRANCH);
    expect(run.inputs.stack).toMatchObject([
      { position: 1, branch: `${BRANCH}/pr-1`, state: "in_review", pr: { number: 7 } },
      { position: 2, branch: `${BRANCH}/pr-2`, state: "failed" },
    ]);

    // Its page shows the stack from the start, also when it gets no sandbox and ends before its stack step.
    const shown = await db.select().from(stackItems).where(eq(stackItems.runId, run.id));
    expect(shown.map((r) => [r.position, r.state, r.prNumber]).sort()).toEqual([[1, "in_review", 7], [2, "failed", null]]);
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, run.id));
    const again = await handOff({ stacked: true });
    expect(again.branch).toBe(BRANCH);
    expect(again.inputs.stack).toEqual(run.inputs.stack);
  });

  it("starts on a fresh branch when the last run was cancelled, or built on another base or in another shape", async () => {
    await ran({ status: "cancelled" });
    const fresh = await handOff();
    expect(fresh.branch).not.toBe(BRANCH);
    expect(await said()).toBe(`Handed off version 1 to an agent on \`${fresh.branch}\`.`);
    expect(state.audits[0]!.data).not.toHaveProperty("continues");
    await db.delete(runs);
    await ran();
    expect((await handOff({ base: "release" })).branch).not.toBe(BRANCH);
    await db.delete(runs);
    await ran();
    expect((await handOff({ stacked: true })).branch).not.toBe(BRANCH);
  });

  it("leaves a branch alone that another run works on, or whose pull request is done", async () => {
    await ran();
    const other = await ran({ blueprint: "address-feedback", status: "running", planVersionId: null });
    expect((await handOff()).branch).not.toBe(BRANCH);
    await db.delete(runs);
    const failed = await ran();
    expect(other.id).not.toBe(failed.id);
    await db.insert(pullRequests).values({ runId: failed.id, workspaceId, repo: "acme/api", number: 7, url: "u", title: "Refunds", base: "main", head: BRANCH, state: "closed" });
    expect((await handOff()).branch).not.toBe(BRANCH);
  });

  it("leaves a stack alone whose pull requests must move first, or wait for an answer", async () => {
    const merged = await ran({ blueprint: "implement-stack" });
    await step(merged.id, 1, { state: "merged", ...pull(7) });
    await step(merged.id, 2, { state: "failed", ...pull(8) });
    expect((await handOff({ stacked: true })).branch).not.toBe(BRANCH);
    await db.delete(runs);
    const closed = await ran({ blueprint: "implement-stack" });
    await step(closed.id, 1, { state: "skipped", ...pull(7), afterClose: "ask" });
    await step(closed.id, 2, { state: "failed" });
    expect((await handOff({ stacked: true })).branch).not.toBe(BRANCH);
  });

  it("is allowed after a push that needed a person, once its work is kept, and refused after one that is only waiting", async () => {
    const blocked = await ran({ status: "needs_human", error: "Push blocked: a secret" });
    await expect(handOff()).rejects.toThrow("Already handed off by Ana.");
    await keepsWork(blocked.id);
    expect((await handOff()).branch).toBe(BRANCH);
    await expect(handOff()).rejects.toThrow("Already handed off by Ana.");
  });

  it("counts only the newest run on a branch: after an answered question, a failure can be handed off again", async () => {
    await ran({ status: "needs_human" });
    await ran({ status: "failed" });
    expect((await handOff()).branch).toBe(BRANCH);
    expect(await db.select({ status: runs.status }).from(runs).orderBy(desc(runs.createdAt))).toHaveLength(3);
  });
});
