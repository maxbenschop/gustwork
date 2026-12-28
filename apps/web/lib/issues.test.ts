/**
 * `/gustwork fix` on an issue (HALL-115): the short path for small changes, decided like "Make this
 * change" on a new session. Against the real schema (PGlite), so the checks that stop a second
 * request are the real queries. What the worker does with the plan afterwards has its own tests
 * (packages/db/test/short-path.test.ts, apps/worker/test/issue-report.test.ts).
 */
import type { IssueTrigger } from "@gustwork/core";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enqueued: [] as string[],
  provider: "",
  /** The approvals the workspace's plans need. */
  required: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("./db", async () => {
  const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
  return { db: pgliteSystemDb(await migratedPglite()) };
});
vi.mock("./queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));
vi.mock("./redaction", () => ({ redaction: async () => ({ text: (s: string) => s, json: <T,>(v: T) => v }) }));
vi.mock("./approvals", () => ({ approvalState: async () => ({ status: state.required ? { met: false, title: "Needs 1 approval", detail: "Ana Lima can approve it." } : { met: true } }), ruleInputs: async () => ({ rule: { required: state.required } }) }));
vi.mock("./branches", () => ({ runBranch: async (_ws: unknown, title: string, o: { issue?: string }) => ({ branch: `gustwork/${o.issue}-${title.toLowerCase().replace(/\W+/g, "-")}`, branchPrefix: "gustwork/" }) }));
vi.mock("./policy", () => ({ budgetState: async () => [], enabledProviders: async () => [], teamAccess: async () => [] }));
vi.mock("@gustwork/core", async (orig) => ({ ...(await orig<typeof import("@gustwork/core")>()), autoReviewTarget: () => ({ providerId: state.provider, model: "m" }) }));

const { auditEvents, messages, organizations, planVersions, plans, providers, pullRequests, runs, sessions, workspaces } = await import("@gustwork/db");
const { db } = await import("./db");
const { startFromIssue } = await import("./issues");
const { sql } = await import("drizzle-orm");

const KEY = "github:acme/api#12";

const trigger = (o: Partial<IssueTrigger> = {}): IssueTrigger => ({
  command: "fix",
  issue: { tracker: "github", repo: "acme/api", number: 12, url: "https://github.com/acme/api/issues/12", title: "Typo in the refund error", body: "It says 'refnud'." },
  sender: "sam",
  instructions: "",
  ...o,
});

let workspaceId: string;

beforeEach(async () => {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
  state.enqueued = [];
  state.required = 0;
  await db.insert(organizations).values({ name: "Acme" });
  const [p] = await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] } as typeof providers.$inferInsert).returning();
  state.provider = p!.id;
  const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
  workspaceId = ws!.id;
});

const session = async () => (await db.select().from(sessions).where(eq(sessions.issueKey, KEY)))[0]!;
const planRuns = () => db.select().from(runs).where(eq(runs.blueprint, "plan")).orderBy(asc(runs.createdAt));
const allRuns = () => db.select().from(runs);
const said = async (kind: "text" | "event") => (await db.select().from(messages).where(eq(messages.kind, kind)).orderBy(asc(messages.createdAt))).map((m) => m.content);
const waiting = () => db.select().from(messages).where(eq(messages.status, "queued"));
const setRun = (id: string, status: (typeof runs.$inferSelect)["status"]) => db.update(runs).set({ status }).where(eq(runs.id, id));
/** A plan run of the issue's session in `status`, as if an earlier `/gustwork fix` had started it. */
async function earlierRun(status: (typeof runs.$inferSelect)["status"], blueprint = "plan") {
  const [s] = await db.insert(sessions).values({ workspaceId, title: "#12 Typo", issue: trigger().issue, issueKey: KEY }).returning();
  const [r] = await db.insert(runs).values({ workspaceId, sessionId: s!.id, blueprint, inputs: {}, providerId: state.provider, model: "m", harness: "auto", status, createdBy: null }).returning();
  return { sessionId: s!.id, runId: r!.id };
}

describe("/gustwork fix on an issue", { timeout: 60_000 }, () => {
  it("with no approval needed, starts a short plan run in the issue's session for the worker to hand off as one pull request", async () => {
    const result = await startFromIssue(trigger({ instructions: "only the copy" }));
    const s = await session();
    const [run] = await planRuns();
    expect(result).toEqual({ started: "fix", runId: run!.id, sessionId: s.id });
    // The session keeps the issue, so the pull request links it and results go back to it.
    expect(s).toMatchObject({ workspaceId, issue: { tracker: "github", number: 12 } });
    expect(run).toMatchObject({ status: "queued", createdBy: null, providerId: state.provider, model: "m" });
    expect(run!.inputs).toMatchObject({ shortPath: { branch: "gustwork/#12-typo-in-the-refund-error", branchPrefix: "gustwork/", environmentId: null, issueSender: "sam" } });
    expect(run!.inputs.notShortPath).toBeUndefined();
    const question = String(run!.inputs.question);
    expect(question).toContain("Typo in the refund error");
    expect(question).toContain("@sam added: only the copy");
    expect(question).toContain("No PR stack");
    expect(state.enqueued).toEqual([run!.id]);
    expect(await said("event")).toEqual([]);
    // Nothing is handed off yet: that waits for the plan.
    expect(await allRuns()).toHaveLength(1);
  });

  it("with a rule of 1, writes an ordinary plan and keeps the reason for the session and the issue comment", async () => {
    state.required = 1;
    expect(await startFromIssue(trigger())).toMatchObject({ started: "fix" });
    const [run] = await planRuns();
    expect(run!.inputs.shortPath).toBeUndefined();
    expect(String(run!.inputs.question)).toMatch(/^Write a plan for this GitHub issue\./);
    expect(String(run!.inputs.question)).not.toContain("No PR stack");
    expect(String(run!.inputs.notShortPath)).toMatch(/^Plans in this workspace need 1 approval before an agent starts/);
    expect(await said("event")).toEqual([expect.stringMatching(/^Not on the short path: Plans in this workspace need 1 approval/)]);
  });

  describe("a second request for the same issue starts nothing", () => {
    /** Nothing new: no run, no waiting message, no line in the session. */
    async function nothingStarted(before: { runs: number; messages: number }) {
      expect(await allRuns()).toHaveLength(before.runs);
      expect(await waiting()).toEqual([]);
      expect(await db.select().from(messages)).toHaveLength(before.messages);
    }
    const counts = async () => ({ runs: (await allRuns()).length, messages: (await db.select().from(messages)).length });

    it("when the issue already has a plan: that is for `/gustwork implement`", async () => {
      const { sessionId } = await earlierRun("succeeded");
      const [p] = await db.insert(plans).values({ sessionId, title: "Fix the typo" }).returning();
      await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Fix the typo" });
      const before = await counts();
      expect(await startFromIssue(trigger())).toEqual({ ignored: expect.stringContaining("already has a plan"), reply: expect.stringContaining("already has a plan") });
      await nothingStarted(before);
    });

    it.each(["queued", "running", "taken_over"] as const)("while a run is %s", async (status) => {
      await earlierRun(status);
      const before = await counts();
      expect(await startFromIssue(trigger())).toEqual({ ignored: expect.stringContaining("already working on this issue"), reply: expect.stringContaining("already working on this issue") });
      await nothingStarted(before);
    });

    it.each(["succeeded", "failed", "cancelled"] as const)("but a run that %s without a plan does not stand in the way", async (status) => {
      await earlierRun(status);
      expect(await startFromIssue(trigger())).toMatchObject({ started: "fix", runId: expect.any(String) });
      expect(await planRuns()).toHaveLength(2);
    });

    it("while the agent's question from the first is unanswered, so answering it can't lead to a second pull request", async () => {
      const first = await startFromIssue(trigger());
      const runId = "runId" in first ? first.runId! : "";
      // The plan run stopped to ask: it ends as needs_human with no plan.
      await setRun(runId, "needs_human");
      await db.insert(messages).values({ sessionId: (await session()).id, role: "assistant", kind: "question", content: "Which error message?", runId });
      const before = await counts();
      expect(await startFromIssue(trigger({ instructions: "the refund one" }))).toEqual({ ignored: expect.stringContaining("asked a question"), reply: expect.stringContaining("asked a question") });
      await nothingStarted(before);
    });

    it("once that question is answered and the continued run failed without a plan, `/gustwork fix` works again", async () => {
      const { sessionId, runId } = await earlierRun("needs_human");
      const { runId: continued } = { runId: (await db.insert(runs).values({ workspaceId, sessionId, blueprint: "plan", inputs: {}, providerId: state.provider, model: "m", harness: "auto", status: "failed", createdBy: null }).returning())[0]!.id };
      await db.insert(messages).values({ sessionId, role: "assistant", kind: "question", content: "Which error message?", runId, meta: { answeredBy: continued } });
      expect(await startFromIssue(trigger())).toMatchObject({ started: "fix", runId: expect.any(String) });
    });

    it("while an earlier request still waits for the agent", async () => {
      const { sessionId } = await earlierRun("succeeded");
      await db.insert(messages).values({ sessionId, role: "user", content: "An answer on its way", status: "queued", meta: {} });
      const before = await counts();
      expect(await startFromIssue(trigger())).toEqual({ ignored: expect.stringContaining("already waiting"), reply: expect.stringContaining("already waiting") });
      expect(await allRuns()).toHaveLength(before.runs);
      expect(await db.select().from(messages)).toHaveLength(before.messages);
    });

    it("when two deliveries arrive together: one starts, the other is refused", async () => {
      const results = await Promise.all([startFromIssue(trigger()), startFromIssue(trigger())]);
      expect(results.filter((r) => "started" in r)).toHaveLength(1);
      expect(results.filter((r) => "ignored" in r)).toHaveLength(1);
      expect(await planRuns()).toHaveLength(1);
      expect(await db.select().from(messages).where(and(eq(messages.role, "user"), eq(messages.kind, "text")))).toHaveLength(1);
    });
  });
});

describe("/gustwork implement on an issue", { timeout: 60_000 }, () => {
  /** The issue's session with an approved plan, and `open` agent pull requests awaiting review. */
  async function planned(open: number) {
    const { sessionId } = await earlierRun("succeeded");
    const [p] = await db.insert(plans).values({ sessionId, title: "Fix the typo" }).returning();
    await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Fix the typo" });
    for (let i = 1; i <= open; i++) {
      const [r] = await db.insert(runs).values({ workspaceId, blueprint: "implement-plan", inputs: {}, providerId: state.provider, model: "m", harness: "auto", status: "succeeded", branch: `gustwork/done-${i}`, createdBy: null }).returning();
      await db.insert(pullRequests).values({ runId: r!.id, workspaceId, repo: "acme/api", number: i, url: `https://github.com/acme/api/pull/${i}`, title: `PR ${i}`, base: "main", head: `gustwork/done-${i}`, state: "open" });
    }
    return sessionId;
  }
  const handedOff = () => db.select().from(runs).where(eq(runs.blueprint, "implement-stack"));

  const plannedWith = async (content: string) => {
    const [s] = await db.insert(sessions).values({ workspaceId, title: "Add a field", issueKey: KEY, issue: trigger().issue } as typeof sessions.$inferInsert).returning();
    const [p] = await db.insert(plans).values({ sessionId: s!.id, title: "Add a field" }).returning();
    await db.insert(planVersions).values({ planId: p!.id, version: 1, content });
  };

  it("hands off a plan whose steps are all in the workspace's repository", async () => {
    await plannedWith("# Add a field\n\n## PR stack\n\n### PR 1 — Serve the field\n- Repository: acme/api\n\n### PR 2 — Document it\n- a\n");
    expect(await startFromIssue(trigger({ command: "implement", instructions: "Touch only a.ts." }))).toMatchObject({ started: "implement" });
    const started = await handedOff();
    expect(started).toHaveLength(1);
    // Its pull request is named after the plan, not the comment (gustwork#320).
    expect(started[0]!.inputs).toMatchObject({ title: "Add a field", instructions: "Touch only a.ts." });
  });

  it("goes on where the last run stopped when that one failed (gustwork#372)", async () => {
    await planned(0);
    await startFromIssue(trigger({ command: "implement" }));
    const [first] = await handedOff();
    // Two hand-offs of one plan would get the same name here: this one is told apart by its suffix.
    await db.update(runs).set({ status: "failed", branch: `${first!.branch}-abc123` }).where(eq(runs.id, first!.id));
    expect(await startFromIssue(trigger({ command: "implement" }))).toMatchObject({ started: "implement" });
    const second = (await handedOff()).find((r) => r.id !== first!.id)!;
    expect(second).toMatchObject({ status: "queued", branch: `${first!.branch}-abc123`, branchPrefix: "gustwork/" });
    expect(await startFromIssue(trigger({ command: "implement" }))).toEqual({ ignored: "version 1 of the plan is already handed off", reply: "Gustwork didn't start an agent. Version 1 of the plan is already handed off." });
  });

  it("says on the issue that the plan still needs approval, without naming who can give it", async () => {
    await planned(0);
    state.required = 1;
    const r = await startFromIssue(trigger({ command: "implement" }));
    expect(r).toEqual({ ignored: expect.stringContaining("Ana Lima"), reply: "Gustwork didn't start an agent. Version 1 of the plan still needs approval in Gustwork before it can be handed off." });
    expect(await handedOff()).toEqual([]);
  });

  it("says on the issue that there is no plan yet", async () => {
    const r = await startFromIssue(trigger({ command: "implement" }));
    expect(r).toEqual({ ignored: expect.stringContaining("no plan for this issue yet"), reply: expect.stringContaining("comment `/gustwork plan` first") });
  });

  it("refuses a plan with steps in another repository: one run would implement them here (gustwork#213)", async () => {
    await plannedWith("# Add a field\n\n## PR stack\n\n### PR 1 — Serve the field\n- a\n\n### PR 2 — Read the field\n- Repository: acme/client\n");
    expect(await startFromIssue(trigger({ command: "implement" }))).toEqual({ ignored: "version 1 of the plan has steps in acme/client: hand it off from the session in Gustwork, which starts a run in each repository", reply: "Gustwork didn't start an agent. Version 1 of the plan has steps in more than one repository. Hand it off from its session in Gustwork." });
    expect(await handedOff()).toEqual([]);
    expect(state.enqueued).toEqual([]);
  });

  it("over the workspace's review cap (gustwork#214), saves the hand-off and waits, like a hand-off from the UI", async () => {
    await db.update(workspaces).set({ reviewCap: 1 }).where(eq(workspaces.id, workspaceId));
    const sessionId = await planned(1);
    const result = await startFromIssue(trigger({ command: "implement" }));
    const [run] = await handedOff();
    expect(run!.heldForReviewAt).not.toBeNull();
    expect(result).toEqual({ started: "implement", runId: run!.id, sessionId, waiting: "Waiting for review capacity: 1 agent pull request is open in this workspace (the cap is 1)." });
    expect(await said("event")).toEqual([expect.stringMatching(/^Waiting for review capacity: 1 agent pull request is open/)]);
    const [event] = await db.select().from(auditEvents).where(eq(auditEvents.action, "plan.handed_off"));
    expect(event!.data).toMatchObject({ runId: run!.id, waitingForReview: true });
  });

  it("under the cap, starts at once", async () => {
    await db.update(workspaces).set({ reviewCap: 2 }).where(eq(workspaces.id, workspaceId));
    await planned(1);
    const result = await startFromIssue(trigger({ command: "implement" }));
    const [run] = await handedOff();
    expect(run!.heldForReviewAt).toBeNull();
    expect(result).not.toHaveProperty("waiting");
    expect(state.enqueued).toEqual([run!.id]);
  });
});
