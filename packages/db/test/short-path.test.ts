/**
 * gustwork#195: "Make this change". When a short-path plan run has written its plan, the worker hands
 * it off as one pull request, unless the workspace's plans now need approval.
 * Runs on PGlite (in process) with Gustwork's schema.
 */
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { handOffShortPlan } from "../src/short-path";
import { auditEvents, messages, organizations, planVersions, plans, runEvents, runs, sessions, users, workspaces } from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const SHORT = { branch: "gustwork/fix-typo-a1b2c3", branchPrefix: "gustwork/", environmentId: null };

describe("handOffShortPlan (Postgres)", () => {
  let db: Db;
  let ids: { org: string; ana: string; ws: string; session: string; plan: string; version: string; run: typeof runs.$inferSelect };

  /** A workspace whose plans need `required` approvals, and a finished short-path plan run in it that wrote version 1. */
  async function setup(o: { required?: number | null; short?: boolean; author?: "active" | "removed" } = {}) {
    db = pgliteSystemDb(await migratedPglite());
    const [org] = await db.insert(organizations).values({ name: "Test" }).returning();
    const [ana] = await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@test.dev", status: o.author ?? "active" }).returning();
    const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", requiredApprovals: o.required === undefined ? 0 : o.required }).returning();
    const [s] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Fix the typo", createdBy: ana!.id }).returning();
    const [run] = await db
      .insert(runs)
      .values({ workspaceId: ws!.id, sessionId: s!.id, blueprint: "plan", inputs: { question: "Fix the typo", ...(o.short === false ? {} : { shortPath: SHORT }) }, providerId: null, model: "m", harness: "auto", status: "succeeded", createdBy: ana!.id })
      .returning();
    const [p] = await db.insert(plans).values({ sessionId: s!.id, title: "Fix the typo" }).returning();
    const [v] = await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Fix the typo\n\n- Files: a.ts", createdBy: ana!.id }).returning();
    await db.insert(messages).values({ sessionId: s!.id, role: "assistant", kind: "plan", content: "Fix the typo", runId: run!.id, planVersionId: v!.id });
    ids = { org: org!.id, ana: ana!.id, ws: ws!.id, session: s!.id, plan: p!.id, version: v!.id, run: run! };
  }

  const implementRuns = () => db.select().from(runs).where(and(eq(runs.workspaceId, ids.ws), eq(runs.blueprint, "implement-plan")));
  const notes = async () => (await db.select().from(messages).where(and(eq(messages.sessionId, ids.session), eq(messages.kind, "event")))).map((m) => m.content);

  describe("with no approval needed", () => {
    beforeEach(() => setup(), 60_000);

    it("hands the plan off as one pull request on the branch named at the start, and records the short path", async () => {
      const outcome = await handOffShortPlan(db, ids.run);
      expect(outcome).toEqual({ runId: expect.any(String) });
      const [next] = await implementRuns();
      expect(next).toMatchObject({ planVersionId: ids.version, branch: SHORT.branch, branchPrefix: "gustwork/", createdBy: ids.ana, model: "m", status: "queued" });
      expect(next!.inputs).toMatchObject({ plan: "# Fix the typo\n\n- Files: a.ts", title: "Fix the typo", shortPath: true });
      expect((await db.select().from(plans).where(eq(plans.id, ids.plan)))[0]!.status).toBe("handed_off");
      // Run timeline and audit log.
      expect((await db.select().from(runEvents).where(eq(runEvents.runId, next!.id))).map((e) => e.event)).toEqual([{ type: "handoff.short_path", by: "Ana", version: 1 }]);
      const [audit] = await db.select().from(auditEvents).where(eq(auditEvents.action, "plan.handed_off"));
      expect(audit).toMatchObject({ actorId: ids.ana, summary: 'Handed off version 1 of Fix the typo to an agent on the short path for small changes' });
      expect(audit!.data).toMatchObject({ shortPath: true, withoutApproval: false, blueprint: "implement-plan", runId: next!.id });
      const said = await db.select().from(messages).where(and(eq(messages.sessionId, ids.session), eq(messages.runId, next!.id)));
      expect(said[0]!.content).toContain("as one pull request on `gustwork/fix-typo-a1b2c3`");
    });

    it("hands off once: a second call, or a hand-off from the session first, starts nothing", async () => {
      await handOffShortPlan(db, ids.run);
      expect(await handOffShortPlan(db, ids.run)).toEqual({ skipped: "already handed off" });
      expect(await implementRuns()).toHaveLength(1);
    });
  });

  it("stops at the plan when the workspace now needs an approval, and says so in the session", async () => {
    await setup({ required: 1 });
    expect(await handOffShortPlan(db, ids.run)).toMatchObject({ skipped: expect.stringContaining("need 1 approval") });
    expect(await implementRuns()).toEqual([]);
    expect(await notes()).toEqual([expect.stringMatching(/^Not handed off: plans in this workspace now need 1 approval/)]);
  }, 60_000);

  it("stops at the plan when it has a step in another repository: one pull request can't span them (gustwork#213)", async () => {
    await setup();
    await db.update(planVersions).set({ content: "# Fix the typo\n\n## PR stack\n\n### PR 1 — Fix it in the client\n- Repository: acme/client\n" }).where(eq(planVersions.id, ids.version));
    expect(await handOffShortPlan(db, ids.run)).toMatchObject({ skipped: expect.stringContaining("steps in acme/client") });
    expect(await implementRuns()).toEqual([]);
    expect(await notes()).toEqual(["Not handed off: the plan has steps in acme/client. Hand it off from the session, which starts a run in each repository."]);
  }, 60_000);

  it("stops at the plan when the person who asked has left", async () => {
    await setup({ author: "removed" });
    expect(await handOffShortPlan(db, ids.run)).toMatchObject({ skipped: expect.stringContaining("no longer in the organization") });
    expect(await implementRuns()).toEqual([]);
  }, 60_000);

  describe("asked for with `/gustwork fix` on an issue (HALL-115)", () => {
    const ISSUE = { tracker: "github" as const, repo: "acme/gustwork", number: 12, url: "https://github.com/acme/gustwork/issues/12" };
    /** The same finished plan run, but started from an issue: nobody is signed in, so it has no creator. */
    async function fromIssue(required = 0) {
      await setup({ required });
      await db.update(sessions).set({ issue: ISSUE, issueKey: "github:acme/gustwork#12" }).where(eq(sessions.id, ids.session));
      const inputs = { question: "Fix the typo", shortPath: { ...SHORT, issueSender: "sam" } };
      const [run] = await db.update(runs).set({ createdBy: null, inputs }).where(eq(runs.id, ids.run.id)).returning();
      ids.run = run!;
    }

    it("hands the plan off with no person, and the audit log names the tracker account", async () => {
      await fromIssue();
      expect(await handOffShortPlan(db, ids.run)).toEqual({ runId: expect.any(String) });
      const [next] = await implementRuns();
      expect(next).toMatchObject({ planVersionId: ids.version, sessionId: ids.session, branch: SHORT.branch, createdBy: null, status: "queued" });
      expect((await db.select().from(runEvents).where(eq(runEvents.runId, next!.id))).map((e) => e.event)).toEqual([{ type: "handoff.short_path", by: "GitHub @sam", version: 1 }]);
      const [audit] = await db.select().from(auditEvents).where(eq(auditEvents.action, "plan.handed_off"));
      expect(audit).toMatchObject({ actorId: null, actorName: "GitHub @sam", source: "system" });
      expect(audit!.data).toMatchObject({ shortPath: true, via: "github_issue", sender: "sam", issue: ISSUE.url, runId: next!.id });
    }, 60_000);

    it("opens one pull request per issue: a second plan of the same session is not handed off while the first hand-off stands", async () => {
      await fromIssue();
      const first = await handOffShortPlan(db, ids.run);
      // A question answered after the fact: its continued plan run wrote another plan, as a new version.
      const [run2] = await db.insert(runs).values({ workspaceId: ids.ws, sessionId: ids.session, blueprint: "plan", inputs: ids.run.inputs, providerId: null, model: "m", harness: "auto", status: "succeeded", createdBy: ids.ana }).returning();
      const [p2] = await db.insert(plans).values({ sessionId: ids.session, title: "Fix the typo again" }).returning();
      const [v2] = await db.insert(planVersions).values({ planId: p2!.id, version: 1, content: "# Fix the typo again" }).returning();
      await db.insert(messages).values({ sessionId: ids.session, role: "assistant", kind: "plan", content: "Fix the typo again", runId: run2!.id, planVersionId: v2!.id });

      expect(await handOffShortPlan(db, run2!)).toEqual({ skipped: expect.stringContaining("already has a pull request from the short path") });
      expect(await implementRuns()).toHaveLength(1);
      expect((await db.select().from(plans).where(eq(plans.id, p2!.id)))[0]!.status).toBe("draft");
      expect(await notes()).toEqual([expect.stringMatching(/^Not handed off: this session already has a pull request from the short path/)]);

      // Also once the first pull request is open (its run succeeded); a failed first hand-off frees the path.
      const firstId = first && "runId" in first ? first.runId : "";
      await db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, firstId));
      expect(await handOffShortPlan(db, run2!)).toMatchObject({ skipped: expect.stringContaining("already has a pull request") });
      await db.update(runs).set({ status: "failed" }).where(eq(runs.id, firstId));
      expect(await handOffShortPlan(db, run2!)).toEqual({ runId: expect.any(String) });
      expect(await implementRuns()).toHaveLength(2);
    }, 60_000);

    it("stops at the plan when the workspace now needs an approval", async () => {
      await fromIssue(1);
      expect(await handOffShortPlan(db, ids.run)).toMatchObject({ skipped: expect.stringContaining("need 1 approval") });
      expect(await implementRuns()).toEqual([]);
    }, 60_000);

    it("a run with no creator that did not come from an issue is not handed off", async () => {
      await setup();
      const [run] = await db.update(runs).set({ createdBy: null }).where(eq(runs.id, ids.run.id)).returning();
      expect(await handOffShortPlan(db, run!)).toMatchObject({ skipped: expect.stringContaining("no longer in the organization") });
      expect(await implementRuns()).toEqual([]);
    }, 60_000);
  });

  it("leaves ordinary plan runs alone", async () => {
    await setup({ short: false });
    expect(await handOffShortPlan(db, ids.run)).toBeNull();
    expect(await implementRuns()).toEqual([]);
  }, 60_000);
});
