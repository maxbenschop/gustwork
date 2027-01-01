/**
 * HALL-87: a continued run reuses the PR an earlier run opened, and the review inbox keeps that PR's
 * title and author. Runs on PGlite with Gustwork's schema, so the real upsert is exercised.
 */
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { carryOutReady, READY_REQUEST_STALE_MS, recordAiReview, recordFixRound, recordPullRequest, recordReadyByRun, requestReady, requestReadyReviewers, type PrFacts } from "../src/pr-reviews";
import { auditEvents, organizations, pullRequests, runs, users, workspaces } from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const facts = (over: Partial<PrFacts> = {}): PrFacts => ({
  number: 42,
  url: "https://github.com/acme/api/pull/42",
  title: "Add payout retries",
  base: "main",
  head: "gustwork/run-1",
  headSha: "a".repeat(40),
  additions: 10,
  deletions: 2,
  files: ["lib/payouts.rb"],
  owners: [],
  stack: { position: 1, total: 1 },
  ...over,
});

describe("recordPullRequest (Postgres)", () => {
  let db: Db;
  const ids = { ana: "", ben: "", first: "", continued: "" };
  const row = async (number: number) => (await db.select().from(pullRequests).where(eq(pullRequests.number, number)))[0]!;

  beforeAll(async () => {
    db = pgliteSystemDb(await migratedPglite());
    const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
    const [ana, ben] = await db
      .insert(users)
      .values(["Ana", "Ben"].map((name) => ({ organizationId: org!.id, name, email: `${name.toLowerCase()}@test.dev` })))
      .returning();
    const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
    // Ana hands the work off; the agent asks a question and Ben answers it, which starts the second run.
    const [first, continued] = await db
      .insert(runs)
      .values([ana!.id, ben!.id].map((createdBy) => ({ workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdBy })))
      .returning();
    Object.assign(ids, { ana: ana!.id, ben: ben!.id, first: first!.id, continued: continued!.id });
  }, 60_000);

  it("keeps the title and author of a PR a continued run reused, and takes its new size and head", async () => {
    await recordPullRequest(db, ids.first, facts());
    const answered = "Add payout retries\n\nThe agent asked: Which client?\nAnswer (from Ben): Use the v2 client";
    await recordPullRequest(db, ids.continued, facts({ reused: true, title: answered, headSha: "b".repeat(40), additions: 14, files: ["lib/payouts.rb", "lib/client.rb"] }));
    expect(await db.select().from(pullRequests)).toHaveLength(1);
    expect(await row(42)).toMatchObject({
      title: "Add payout retries",
      authorId: ids.ana,
      runId: ids.continued,
      headSha: "b".repeat(40),
      additions: 14,
      files: ["lib/payouts.rb", "lib/client.rb"],
    });
  });

  it("stores a reused PR the inbox has not seen with the run's title and author", async () => {
    // The earlier run opened the PR and stopped before its facts were recorded.
    await recordPullRequest(db, ids.continued, facts({ number: 43, url: "https://github.com/acme/api/pull/43", head: "gustwork/run-2", reused: true, title: "Add refund retries" }));
    expect(await row(43)).toMatchObject({ title: "Add refund retries", authorId: ids.ben, runId: ids.continued, state: "open" });
  });

  it("still takes the title of a PR the same run records again", async () => {
    await recordPullRequest(db, ids.first, facts({ number: 44, url: "https://github.com/acme/api/pull/44", head: "gustwork/run-3", title: "[1/2] Add field" }));
    await recordPullRequest(db, ids.first, facts({ number: 44, url: "https://github.com/acme/api/pull/44", head: "gustwork/run-3", title: "[1/3] Add field" }));
    expect(await row(44)).toMatchObject({ title: "[1/3] Add field", authorId: ids.ana });
  });

  // gustwork#400: 0 findings means a complete review that found nothing, and shows as "No issues".
  it("never stores an incomplete AI review as one with a number of findings", async () => {
    await recordPullRequest(db, ids.first, facts({ number: 45, url: "https://github.com/acme/api/pull/45", head: "gustwork/run-4" }));
    expect(await row(45)).toMatchObject({ aiFindings: null, aiBlocking: null, aiReview: null });
    await recordAiReview(db, ids.first, { number: 45, findings: 0, blocking: 0, body: "**Review incomplete.**", incomplete: true });
    expect(await row(45)).toMatchObject({ aiFindings: null, aiBlocking: 0, aiReview: "**Review incomplete.**" });
    // What the other reviewers called blocking still counts.
    await recordAiReview(db, ids.first, { number: 45, findings: 3, blocking: 1, body: "**Review incomplete.** 1 blocking", incomplete: true });
    expect(await row(45)).toMatchObject({ aiFindings: null, aiBlocking: 1 });
    await recordAiReview(db, ids.first, { number: 45, findings: 0, blocking: 0, body: "No findings from security." });
    expect(await row(45)).toMatchObject({ aiFindings: 0, aiBlocking: 0, aiReview: "No findings from security." });
  });

  // gustwork#16: a review of the fix that found nothing new is not posted, so the round itself moves the numbers.
  it("takes what a fix round left as the PR's blocking findings, until a later review replaces both", async () => {
    await recordPullRequest(db, ids.first, facts({ number: 46, url: "https://github.com/acme/api/pull/46", head: "gustwork/run-5" }));
    expect(await row(46)).toMatchObject({ aiFixRound: null });
    await recordAiReview(db, ids.first, { number: 46, findings: 3, blocking: 2, body: "2 blocking" });
    await recordFixRound(db, ids.first, { number: 46, findings: 2 });
    expect(await row(46)).toMatchObject({ aiFixRound: { findings: 2 }, aiFindings: 3, aiBlocking: 2 });
    await recordFixRound(db, ids.first, { number: 46, findings: 2, fixed: 1, left: 1 });
    expect(await row(46)).toMatchObject({ aiFixRound: { findings: 2, fixed: 1, left: 1 }, aiFindings: 2, aiBlocking: 1, aiReview: "2 blocking" });
    await recordAiReview(db, ids.first, { number: 46, findings: 0, blocking: 0, body: "No findings from security." });
    expect(await row(46)).toMatchObject({ aiFixRound: null, aiFindings: 0, aiBlocking: 0 });
    // The review of the fix couldn't be read: the number of findings stays unknown.
    await recordAiReview(db, ids.first, { number: 46, findings: 1, blocking: 1, body: "**Review incomplete.**", incomplete: true });
    await recordFixRound(db, ids.first, { number: 46, findings: 1, fixed: 0, left: 1 });
    expect(await row(46)).toMatchObject({ aiFindings: null, aiBlocking: 1 });
  });

  describe("asking reviewers once a draft is ready (HALL-98)", () => {
    const pr = (number: number, over: Partial<PrFacts> = {}) => facts({ number, url: `https://github.com/acme/api/pull/${number}`, head: `gustwork/run-${number}`, reviewers: ["priya", "acme/backend"], ...over });
    const forge = (fail = false) => {
      const asked: { repo: string; pr: number; reviewers: string[] }[] = [];
      return {
        asked,
        requestReviewers: async (input: { repo: string; pr: number; reviewers: string[] }) => {
          asked.push(input);
          if (fail) throw new Error("502 from the host");
          return { requested: input.reviewers.slice(0, 1), problems: input.reviewers.slice(1).map((r) => `no ${r}`) };
        },
      };
    };

    it("leaves a draft alone, asks once it is ready, and never asks twice", async () => {
      await recordPullRequest(db, ids.first, pr(50));
      const f = forge();
      expect(await requestReadyReviewers(db, await row(50), { state: "open", draft: true }, f)).toBeNull();
      // A host that can't say whether it is a draft is not taken to mean "ready".
      expect(await requestReadyReviewers(db, await row(50), { state: "open" }, f)).toBeNull();
      expect(f.asked).toEqual([]);
      const stale = await row(50);
      expect(await requestReadyReviewers(db, stale, { state: "open", draft: false }, f)).toEqual({ requested: ["priya"], problems: ["no acme/backend"] });
      expect(f.asked).toEqual([{ repo: "acme/api", pr: 50, reviewers: ["priya", "acme/backend"] }]);
      expect((await row(50)).reviewersRequestedAt).toBeInstanceOf(Date);
      // The next sync, and another worker that read the row before this one asked.
      expect(await requestReadyReviewers(db, await row(50), { state: "open", draft: false }, f)).toBeNull();
      expect(await requestReadyReviewers(db, stale, { state: "open", draft: false }, f)).toBeNull();
      expect(f.asked).toHaveLength(1);
      // A continued run that reuses the PR doesn't make them asked again.
      await recordPullRequest(db, ids.continued, pr(50, { reused: true }));
      expect((await row(50)).reviewersRequestedAt).toBeInstanceOf(Date);
    });

    it("asks again at the next sync when the host failed", async () => {
      await recordPullRequest(db, ids.first, pr(51));
      await expect(requestReadyReviewers(db, await row(51), { state: "open", draft: false }, forge(true))).rejects.toThrow("502");
      expect((await row(51)).reviewersRequestedAt).toBeNull();
      const f = forge();
      expect(await requestReadyReviewers(db, await row(51), { state: "open", draft: false }, f)).not.toBeNull();
      expect(f.asked).toHaveLength(1);
    });

    it("asks nothing for a PR whose reviewers were asked as it opened, one without reviewers, or a closed one", async () => {
      const f = forge();
      await recordPullRequest(db, ids.first, pr(52, { reviewersRequested: true }));
      expect((await row(52)).reviewersRequestedAt).toBeInstanceOf(Date);
      await recordPullRequest(db, ids.first, pr(53, { reviewers: [] }));
      await recordPullRequest(db, ids.first, pr(54));
      expect(await requestReadyReviewers(db, await row(52), { state: "open", draft: false }, f)).toBeNull();
      expect(await requestReadyReviewers(db, await row(53), { state: "open", draft: false }, f)).toBeNull();
      expect(await requestReadyReviewers(db, await row(54), { state: "merged", draft: false }, f)).toBeNull();
      expect(f.asked).toEqual([]);
    });
  });

  // gustwork#204: "Mark ready for review" on a stack step or in the review inbox, and the workspace setting.
  describe("marking a draft ready for review (gustwork#204)", () => {
    const pr = (number: number, over: Partial<PrFacts> = {}) => facts({ number, url: `https://github.com/acme/api/pull/${number}`, head: `gustwork/run-1/pr-${number}`, draft: true, ...over });
    const forge = (fail = false) => {
      const marked: { repo: string; pr: number; draft: boolean }[] = [];
      const asked: number[] = [];
      return {
        marked,
        asked,
        setDraft: async (input: { repo: string; pr: number; draft: boolean }) => {
          if (fail) throw new Error("GitHub POST /graphql failed: Resource not accessible by integration");
          marked.push(input);
        },
        requestReviewers: async (input: { repo: string; pr: number; reviewers: string[] }) => {
          asked.push(input.pr);
          return { requested: input.reviewers, problems: [] };
        },
      };
    };
    const audits = async (number: number) => (await db.select().from(auditEvents).where(eq(auditEvents.targetId, `acme/api#${number}`))).filter((e) => e.action === "pull_request.marked_ready");

    it("records whether a run opened the PR as a draft, and keeps what is known when a continued run reuses it", async () => {
      await recordPullRequest(db, ids.first, pr(60));
      await recordPullRequest(db, ids.first, pr(61, { draft: false }));
      expect((await row(60)).draft).toBe(true);
      expect((await row(61)).draft).toBe(false);
      await recordPullRequest(db, ids.continued, pr(60, { reused: true, draft: undefined }));
      expect((await row(60)).draft).toBe(true);
    });

    it("marks one step ready under the name of who asked, asks its reviewers, and leaves the rest of the stack drafts", async () => {
      await recordPullRequest(db, ids.first, pr(62, { stack: { position: 1, total: 2 }, reviewers: ["priya"] }));
      await recordPullRequest(db, ids.first, pr(63, { stack: { position: 2, total: 2 }, reviewers: ["priya"] }));
      const f = forge();
      // Nothing was asked yet: the worker does nothing on its own.
      expect(await carryOutReady(db, await row(62), f)).toEqual({ outcome: "none" });
      expect(await requestReady(db, (await row(62)).id, ids.ben)).toBe(true);
      // A second press while the first is with the worker joins it.
      expect(await requestReady(db, (await row(62)).id, ids.ana)).toBe(false);
      const asked = await row(62);
      expect(asked).toMatchObject({ draft: true, readyRequestedBy: ids.ben });

      const done = await carryOutReady(db, asked, f);
      expect(done).toMatchObject({ outcome: "ready", reviewers: { requested: ["priya"], problems: [] } });
      expect(f.marked).toEqual([{ repo: "acme/api", pr: 62, draft: false }]);
      expect(f.asked).toEqual([62]);
      expect(await row(62)).toMatchObject({ draft: false, readyRequestedAt: null, readyError: null });
      expect((await row(62)).reviewersRequestedAt).toBeInstanceOf(Date);
      // The step above it is untouched.
      expect(await row(63)).toMatchObject({ draft: true, readyRequestedAt: null, reviewersRequestedAt: null });

      const [event, ...more] = await audits(62);
      expect(more).toEqual([]);
      expect(event).toMatchObject({ actorId: ids.ben, actorName: "Ben", actorKind: "person", category: "runs", summary: "Marked acme/api#62 ready for review", targetType: "pull_request" });
      expect(event!.data).toMatchObject({ repo: "acme/api", prNumber: 62, runId: ids.first });
      expect(await audits(63)).toEqual([]);

      // Another worker that read the row before this one finished records nothing more, and it can't be asked again.
      expect(await carryOutReady(db, asked, f)).toEqual({ outcome: "none" });
      expect(await audits(62)).toHaveLength(1);
      expect(await requestReady(db, asked.id, ids.ana)).toBe(false);
    });

    it("leaves the PR a draft with the host's reason when the host refuses, and can be asked again", async () => {
      await recordPullRequest(db, ids.first, pr(64));
      await requestReady(db, (await row(64)).id, ids.ana);
      const done = await carryOutReady(db, await row(64), forge(true));
      expect(done).toMatchObject({ outcome: "failed", error: expect.stringContaining("Resource not accessible") });
      expect(await row(64)).toMatchObject({ draft: true, readyRequestedAt: null, readyError: expect.stringContaining("Resource not accessible") });
      expect(await audits(64)).toEqual([]);
      // Pressing again clears the old reason and asks anew.
      expect(await requestReady(db, (await row(64)).id, ids.ana)).toBe(true);
      expect((await row(64)).readyError).toBeNull();
      expect((await carryOutReady(db, await row(64), forge())).outcome).toBe("ready");
    });

    it("lets a request the worker never picked up be asked again, and refuses a closed or merged PR", async () => {
      await recordPullRequest(db, ids.first, pr(65));
      const id = (await row(65)).id;
      const then = new Date("2026-12-01T10:00:00Z");
      expect(await requestReady(db, id, ids.ana, then)).toBe(true);
      expect(await requestReady(db, id, ids.ana, new Date(then.getTime() + READY_REQUEST_STALE_MS - 1))).toBe(false);
      expect(await requestReady(db, id, ids.ben, new Date(then.getTime() + READY_REQUEST_STALE_MS))).toBe(true);
      expect((await row(65)).readyRequestedBy).toBe(ids.ben);
      await db.update(pullRequests).set({ state: "merged", readyRequestedAt: null }).where(eq(pullRequests.id, id));
      expect(await requestReady(db, id, ids.ana)).toBe(false);
    });

    /** `db`, except that the audit log can't be written: the insert fails inside the real transaction. */
    const auditDown = () =>
      new Proxy(db, {
        get: (target, key) => {
          if (key !== "transaction") return Reflect.get(target, key);
          return (run: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) =>
              run(
                new Proxy(tx, {
                  get: (t, k) => (k === "insert" ? () => ({ values: async () => Promise.reject(new Error("audit log unavailable")) }) : Reflect.get(t, k)),
                }),
              ),
            );
        },
      }) as Db;

    it("keeps the request when the audit event can't be written, so the retry records it", async () => {
      await recordPullRequest(db, ids.first, pr(67));
      await requestReady(db, (await row(67)).id, ids.ana);
      const f = forge();
      await expect(carryOutReady(auditDown(), await row(67), f)).rejects.toThrow("audit log unavailable");
      // Ready on the host, but the row still holds the request: nothing was cleared without its audit event.
      expect(f.marked).toHaveLength(1);
      expect(await row(67)).toMatchObject({ draft: true, readyRequestedBy: ids.ana });
      expect((await row(67)).readyRequestedAt).toBeInstanceOf(Date);
      expect(await audits(67)).toEqual([]);
      // The sync's retry carries it out again and writes the one event.
      expect((await carryOutReady(db, await row(67), f)).outcome).toBe("ready");
      expect(await row(67)).toMatchObject({ draft: false, readyRequestedAt: null });
      expect(await audits(67)).toMatchObject([{ actorId: ids.ana, summary: "Marked acme/api#67 ready for review" }]);
    });

    it("doesn't call a PR ready by its run when the audit event can't be written", async () => {
      await recordPullRequest(db, ids.first, pr(68));
      await expect(recordReadyByRun(auditDown(), ids.first, 68)).rejects.toThrow("audit log unavailable");
      expect((await row(68)).draft).toBe(true);
      expect(await audits(68)).toEqual([]);
    });

    it("records a PR its run marked ready as the system's doing", async () => {
      await recordPullRequest(db, ids.first, pr(66));
      await recordReadyByRun(db, ids.first, 66);
      expect((await row(66)).draft).toBe(false);
      const [event] = await audits(66);
      expect(event).toMatchObject({ actorId: null, actorKind: "system", summary: "Marked acme/api#66 ready for review: CI passed and Gustwork's review had no blocking findings" });
      expect(event!.data).toMatchObject({ automatic: true });
      // A PR the inbox never recorded has nothing to update, and nothing is logged for it.
      await recordReadyByRun(db, ids.first, 999);
      expect(await audits(999)).toEqual([]);
    });
  });
});
