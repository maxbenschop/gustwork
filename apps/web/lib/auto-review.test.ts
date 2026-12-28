/** Which run a pull request event queues: the right workspace, once per commit, and only the new commits on a push. */
import type { PullRequestEvent } from "@gustwork/core";
import { providers, runs, workspaces } from "@gustwork/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  workspaces: [] as Row[],
  providers: [] as Row[],
  /** What the enabled providers were asked for: only reviewers run here (gustwork#403). */
  uses: [] as (string | undefined)[],
  runs: [] as Row[],
  teams: [] as Row[],
  budgets: [] as Row[],
  inserted: [] as Row[],
  cancelled: [] as string[],
  enqueued: [] as string[],
  /** Runs a worker picked up between the read and the cancel: the cancel misses them. */
  started: [] as string[],
}));

vi.mock("server-only", () => ({}));
/** The rule for the default environment is tested on a real database (apps/worker/test/turns.test.ts). */
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), defaultEnvironmentId: async () => "env-default" }));
/** Loading teams and budgets is lib/policy.ts; the rule that uses them is real (autoReviewTarget in @gustwork/core). */
vi.mock("./policy", () => ({ teamAccess: async () => state.teams, budgetState: async () => state.budgets, enabledProviders: async (use?: string) => (state.uses.push(use), state.providers.map((p) => ({ unitId: null, ...p }))) }));
vi.mock("@/lib/queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));

/**
 * Just enough of drizzle for lib/auto-review.ts: reads return the rows this
 * test set up for that table (the SQL filters are not evaluated, so tests give
 * only matching rows), cancelling marks every queued run it may, inserts are recorded.
 */
vi.mock("@/lib/db", () => {
  const rowsOf = (table: unknown) => (table === workspaces ? state.workspaces : table === providers ? state.providers : table === runs ? state.runs : []);
  const query = (result: () => Row[]) => {
    const q: Record<string, unknown> = { then: (resolve: (v: Row[]) => void) => resolve(result()) };
    for (const m of ["from", "where", "orderBy", "limit", "set", "returning"]) q[m] = () => q;
    return q;
  };
  return {
    db: {
      select: () => {
        let table: unknown;
        const q = query(() => rowsOf(table));
        q.from = (t: unknown) => ((table = t), q);
        return q;
      },
      update: () =>
        query(() => {
          const hit = state.runs.filter((r) => r.status === "queued" && !state.started.includes(String(r.id)));
          for (const r of hit) r.status = "cancelled";
          state.cancelled.push(...hit.map((r) => String(r.id)));
          return hit.map((r) => ({ id: r.id }));
        }),
      insert: () => {
        const q = query(() => [{ id: `new-${state.inserted.length}` }]);
        q.values = (v: Row) => (state.inserted.push(v), q);
        return q;
      },
    },
  };
});

const { queueAutoReview } = await import("./auto-review");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const event = (over: Partial<PullRequestEvent> = {}): PullRequestEvent => ({
  action: "opened",
  repo: "acme/api",
  number: 7,
  draft: false,
  baseRef: "release",
  headRef: "fix-typo",
  headSha: A,
  fromFork: false,
  authorIsBot: false,
  ...over,
});
const ws = (over: Row = {}): Row => ({ id: "ws-1", repo: "acme/api", teamId: null, autoReview: "all", autoReviewDrafts: false, autoReviewBots: false, autoReviewModel: null, ...over });
const run = (id: string, status: string, inputs: Row): Row => ({ id, status, inputs: { prNumber: 7, trigger: "webhook", ...inputs } });

beforeEach(() => {
  Object.assign(state, { workspaces: [ws()], providers: [{ id: "p-1", models: ["small", "large"] }], uses: [], runs: [], teams: [], budgets: [], inserted: [], cancelled: [], enqueued: [], started: [] });
});

describe("queueAutoReview", () => {
  it("queues a full review of a newly opened pull request, against the branch it targets", async () => {
    expect(await queueAutoReview(event())).toEqual({ queued: "new-1" });
    expect(state.inserted).toEqual([
      {
        workspaceId: "ws-1",
        blueprint: "review-pr",
        inputs: { prNumber: 7, headSha: A, base: "release", trigger: "webhook" },
        providerId: "p-1",
        environmentId: "env-default",
        model: "small",
        harness: "auto",
        branch: "refs/pull/7/head",
      },
    ]);
    expect(state.enqueued).toEqual(["new-1"]);
    expect(state.uses).toEqual(["review"]);
  });

  it("does nothing for a repository no workspace is connected to", async () => {
    state.workspaces = [];
    expect(await queueAutoReview(event())).toEqual({ skipped: "no workspace is connected to acme/api" });
    expect(state.inserted).toEqual([]);
  });

  it("respects the workspace setting", async () => {
    state.workspaces = [ws({ autoReview: "none" })];
    expect(await queueAutoReview(event())).toMatchObject({ skipped: expect.stringContaining("off") });
    state.workspaces = [ws()];
    expect(await queueAutoReview(event({ draft: true }))).toMatchObject({ skipped: expect.stringContaining("draft") });
    expect(state.inserted).toEqual([]);
    expect(state.enqueued).toEqual([]);
  });

  it("reviews once when several workspaces share the repository: the first that wants it", async () => {
    state.workspaces = [ws({ id: "ws-off", autoReview: "none" }), ws({ id: "ws-2" }), ws({ id: "ws-3" })];
    await queueAutoReview(event());
    expect(state.inserted.map((r) => r.workspaceId)).toEqual(["ws-2"]);
  });

  it("uses the workspace's review model, or the first enabled one when that is gone", async () => {
    state.workspaces = [ws({ autoReviewModel: "p-1::large" })];
    await queueAutoReview(event());
    state.workspaces = [ws({ autoReviewModel: "p-gone::large" })];
    await queueAutoReview(event());
    expect(state.inserted.map((r) => r.model)).toEqual(["large", "small"]);
    state.providers = [];
    expect(await queueAutoReview(event())).toMatchObject({ skipped: expect.stringContaining("no model") });
  });

  it("uses only a model the workspace's team may use", async () => {
    state.providers = [{ id: "p-1", models: ["small"] }, { id: "p-2", models: ["other"] }];
    state.teams = [{ id: "payments", name: "Payments", access: { models: ["p-2"] } }];
    state.workspaces = [ws({ teamId: "payments", autoReviewModel: "p-1::small" })];
    await queueAutoReview(event());
    expect(state.inserted[0]).toMatchObject({ providerId: "p-2", model: "other" });
    state.teams = [{ id: "payments", name: "Payments", access: { models: [] } }];
    expect(await queueAutoReview(event({ headSha: B }))).toMatchObject({ skipped: expect.stringContaining("may not use") });
    expect(state.inserted).toHaveLength(1);
  });

  it("queues nothing while the team's budget is used up", async () => {
    state.teams = [{ id: "payments", name: "Payments", access: {} }];
    state.budgets = [{ id: "b", scope: "team", scopeId: "payments", name: "Payments", amountUsd: 100, alertAt: [], blocks: true, spentUsd: 120 }];
    state.workspaces = [ws({ teamId: "payments" })];
    expect(await queueAutoReview(event())).toMatchObject({ skipped: expect.stringContaining("Payments") });
    expect(state.inserted).toEqual([]);
    expect(state.enqueued).toEqual([]);
  });

  it("does not review the same commit twice", async () => {
    state.runs = [run("r-1", "succeeded", { headSha: A })];
    expect(await queueAutoReview(event({ action: "reopened" }))).toMatchObject({ skipped: expect.stringContaining("already") });
    expect(state.inserted).toEqual([]);
  });

  it("reviews a commit again when its earlier review failed", async () => {
    state.runs = [run("r-1", "failed", { headSha: A })];
    expect(await queueAutoReview(event({ action: "reopened" }))).toEqual({ queued: "new-1" });
  });

  it("reviews only the new commits on a push after a review", async () => {
    state.runs = [run("r-1", "succeeded", { headSha: A })];
    expect(await queueAutoReview(event({ action: "synchronize", before: A, headSha: B }))).toEqual({ queued: "new-1", since: A });
    expect(state.inserted[0]!.inputs).toEqual({ prNumber: 7, headSha: B, base: "release", trigger: "webhook", since: A });
  });

  it("reviews everything on a push when the commit before it was never reviewed", async () => {
    // Opened as a draft (skipped), or its review failed.
    state.runs = [run("r-1", "failed", { headSha: A })];
    await queueAutoReview(event({ action: "synchronize", before: A, headSha: B }));
    expect(state.inserted[0]!.inputs).not.toHaveProperty("since");
  });

  it("replaces a review still waiting for a worker and takes over its range", async () => {
    // Newest first, as the query returns them: A reviewed, B queued (since A), now C arrives.
    state.runs = [run("r-2", "queued", { headSha: B, since: A }), run("r-1", "succeeded", { headSha: A })];
    expect(await queueAutoReview(event({ action: "synchronize", before: B, headSha: C }))).toEqual({ queued: "new-1", since: A });
    expect(state.cancelled).toEqual(["r-2"]);
  });

  it("stays a full review when the review it replaces was one", async () => {
    state.runs = [run("r-1", "queued", { headSha: A })];
    await queueAutoReview(event({ action: "synchronize", before: A, headSha: B }));
    expect(state.cancelled).toEqual(["r-1"]);
    expect(state.inserted[0]!.inputs).not.toHaveProperty("since");
  });

  it("continues from a review a worker just started instead of cancelling it", async () => {
    state.runs = [run("r-1", "queued", { headSha: A })];
    state.started = ["r-1"];
    expect(await queueAutoReview(event({ action: "synchronize", before: A, headSha: B }))).toEqual({ queued: "new-1", since: A });
    expect(state.cancelled).toEqual([]);
  });

  it("leaves reviews people started alone", async () => {
    state.runs = [{ id: "r-1", status: "queued", inputs: { prNumber: 7 } }];
    // The fake cancels every queued run once asked to cancel anything, so this fails if a manual run is ever included.
    await queueAutoReview(event());
    expect(state.cancelled).toEqual([]);
    expect(state.inserted).toHaveLength(1);
  });
});

describe("agent pull requests under a branch pattern (#183)", () => {
  const agentOnly = (over: Row = {}) => ws({ autoReview: "agent", organizationId: "org-1", baseBranch: "main", ...over });

  it("counts a branch one of the workspace's runs made under its prefix as an agent's", async () => {
    state.workspaces = [agentOnly({ branchPattern: "bot/{issue}-{slug}" })];
    state.runs = [{ id: "r-1", status: "succeeded", branch: "bot/ENG-12-fix-login-3fa9c1", branchPrefix: "bot/", inputs: {} }];
    expect(await queueAutoReview(event({ headRef: "bot/ENG-12-fix-login-3fa9c1", authorIsBot: true }))).toEqual({ queued: "new-1" });
  });

  it("keeps the old default as an agent prefix, for pull requests from before branch_prefix was stored", async () => {
    state.workspaces = [agentOnly({ branchPattern: "bot/{slug}" })];
    expect(await queueAutoReview(event({ headRef: "gustwork/fix-1a2b3c" }))).toMatchObject({ queued: expect.any(String) });
  });

  it("skips a person's pull request under a prefix the pattern shares with people", async () => {
    // No run made this branch: matching on `feature/` alone would review every human PR (and bots with bots off).
    state.workspaces = [agentOnly({ branchPattern: "feature/{issue}-{slug}" })];
    expect(await queueAutoReview(event({ headRef: "feature/ENG-5-checkout" }))).toEqual({ skipped: "only pull requests opened by agents are reviewed automatically" });
    state.workspaces = [ws({ organizationId: "org-1", baseBranch: "main", branchPattern: "feature/{issue}-{slug}" })];
    expect(await queueAutoReview(event({ headRef: "feature/deps-bump", authorIsBot: true }))).toEqual({ skipped: "pull requests opened by bots are skipped" });
    expect(state.inserted).toEqual([]);
  });

  it("counts a branch a run pushed, after the pattern changed", async () => {
    state.workspaces = [agentOnly({ branchPattern: "team/{slug}" })];
    state.runs = [{ id: "r-old", status: "succeeded", branch: "bot/fix-1a2b3c", branchPrefix: "bot/", inputs: {} }];
    expect(await queueAutoReview(event({ headRef: "bot/fix-1a2b3c/pr-1" }))).toMatchObject({ queued: expect.any(String) });
  });

  it("never counts a fork's branch", async () => {
    state.workspaces = [agentOnly({ branchPattern: "bot/{slug}" })];
    expect(await queueAutoReview(event({ headRef: "bot/fix", fromFork: true }))).toMatchObject({ skipped: expect.stringContaining("agents") });
    expect(await queueAutoReview(event({ headRef: "gustwork/fix-1a2b3c", fromFork: true, headRepo: "mallory/api" }))).toMatchObject({ skipped: expect.stringContaining("agents") });
  });

  it("counts the agent's branch in the workspace's own fork, and in no other fork (#213)", async () => {
    state.workspaces = [agentOnly({ pushFork: "acme-bot/api" })];
    expect(await queueAutoReview(event({ headRef: "gustwork/fix-1a2b3c", fromFork: true, headRepo: "Acme-Bot/api", authorIsBot: true }))).toMatchObject({ queued: expect.any(String) });
    expect(await queueAutoReview(event({ headRef: "gustwork/fix-1a2b3c", fromFork: true, headRepo: "mallory/api" }))).toMatchObject({ skipped: expect.stringContaining("agents") });
    expect(await queueAutoReview(event({ headRef: "gustwork/fix-1a2b3c", fromFork: true }))).toMatchObject({ skipped: expect.stringContaining("agents") });
  });
});
