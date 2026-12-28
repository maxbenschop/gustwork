import type { Forge, PullRequestStatus } from "@gustwork/core";
import { auditEvents, organizations, pullRequests, runs, sessions, stackItems, workspaces } from "@gustwork/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { cleanUpAbandonedBranches } from "../src/branch-cleanup";
import { testDb } from "./db";

/* The sweep over runs that ended without a merge (gustwork#199), against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const REPO = "acme/gustwork";
const NOW = new Date("2026-12-09T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

type Pr = Pick<PullRequestStatus, "state" | "draft" | "review" | "firstReviewedAt"> & { head: string };

/** A code host with branches and pull requests, recording what the sweep did to it. */
function host(branches: string[], prs: Record<number, Pr> = {}) {
  const there = new Set(branches);
  const comments: Record<number, string> = {};
  const closed: number[] = [];
  const deleted: string[] = [];
  let failing = false;
  let searchSeesNothing = false;
  const forge = {
    findPullRequest: async ({ head }: { head: string }) => {
      if (failing) throw new Error("GitHub GET /pulls failed: 502");
      const hit = searchSeesNothing ? undefined : Object.entries(prs).find(([, p]) => p.head === head && p.state === "open");
      return hit && { number: Number(hit[0]), url: `https://github.com/${REPO}/pull/${hit[0]}`, base: "main" };
    },
    pullRequestStatus: async ({ pr }: { pr: number }) => ({ additions: 0, deletions: 0, base: "main", mergeable: "unknown", headSha: "abc", ...prs[pr]! }),
    postReview: async ({ pr, body }: { pr: number; body: string }) => void (comments[pr] = body),
    setDraft: async () => {},
    closePullRequest: async ({ pr }: { pr: number }) => {
      prs[pr]!.state = "closed";
      closed.push(pr);
    },
    deleteBranch: async ({ branch }: { branch: string }) => {
      // What GitHub does: a pull request whose head goes away is closed with it.
      if (Object.values(prs).some((p) => p.head === branch && p.state === "open")) throw new Error(`deleted the head of an open pull request: ${branch}`);
      if (!there.delete(branch)) return false;
      deleted.push(branch);
      return true;
    },
  } as unknown as Forge;
  return { forge, branches: there, comments, closed, deleted, fail: (on = true) => void (failing = on), lagSearch: () => void (searchSeesNothing = true) };
}

const draft = (head: string): Pr => ({ head, state: "open", draft: true, review: { state: "none", by: [] }, firstReviewedAt: null });

let organizationId: string;
let workspaceId: string;
let sessionId: string;
beforeEach(async () => {
  await db.reset();
  const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
  organizationId = org!.id;
  await db.update(organizations).set({ branchCleanupDays: null }).where(eq(organizations.id, organizationId));
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: REPO }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Work" }).returning();
  sessionId = s!.id;
});

async function run(o: { branch?: string | null; status?: "failed" | "cancelled" | "succeeded" | "needs_human"; ended?: number; blueprint?: string; createdAt?: Date } = {}) {
  const branch = o.branch === undefined ? "gustwork/fix-abc" : o.branch;
  const [r] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: o.blueprint ?? "implement", inputs: {}, model: "m", harness: "auto", branch, status: o.status ?? "failed", finishedAt: daysAgo(o.ended ?? 20), createdAt: o.createdAt ?? daysAgo((o.ended ?? 20) + 1) })
    .returning();
  return r!;
}

const opened = (runId: string, number: number, head: string, state: "open" | "merged" | "closed" = "open") =>
  db.insert(pullRequests).values({ runId, workspaceId, repo: REPO, number, url: `https://github.com/${REPO}/pull/${number}`, title: `PR ${number}`, base: "main", head, state });

const sweep = (h: ReturnType<typeof host>, installDays: number | null = 14) => cleanUpAbandonedBranches(db, h.forge, { organizationId, installDays, now: NOW });
const cleanedAt = async (id: string) => (await db.select({ at: runs.branchesCleanedAt }).from(runs).where(eq(runs.id, id)))[0]!.at;
// The audit log is never truncated: only this test's workspace counts.
const audited = () => db.select().from(auditEvents).where(and(eq(auditEvents.action, "run.branches_cleaned"), sql`${auditEvents.data}->>'workspaceId' = ${workspaceId}`));

describe("cleanUpAbandonedBranches", () => {
  it("closes the untouched draft of a failed run with a comment, deletes its branch and records it", async () => {
    const r = await run();
    await opened(r.id, 7, r.branch!);
    const h = host(["main", r.branch!], { 7: draft(r.branch!) });

    expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
    expect(h.closed).toEqual([7]);
    expect(h.comments[7]).toContain("failed more than 14 days ago");
    expect([...h.branches]).toEqual(["main"]);
    expect(await cleanedAt(r.id)).toBeInstanceOf(Date);
    const [event] = await audited();
    expect(event).toMatchObject({ actorKind: "system", targetType: "run", targetId: r.id, summary: "Closed 1 draft and deleted 1 branch of the implement run in acme/gustwork, which ended without a merge" });
    expect(event!.data).toMatchObject({ repo: REPO, closed: [7], deleted: [r.branch], graceDays: 14, status: "failed" });

    // A second sweep finds nothing left to do.
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(await audited()).toHaveLength(1);
  });

  it("deletes a branch that never got a pull request", async () => {
    const r = await run({ status: "cancelled" });
    const h = host(["main", r.branch!]);
    expect(await sweep(h)).toMatchObject({ closed: 0, deleted: 1 });
    expect(h.deleted).toEqual([r.branch]);
    expect((await audited())[0]!.summary).toBe("Deleted 1 branch of the implement run in acme/gustwork, which ended without a merge");
  });

  it("waits out the grace period, and leaves runs that did not end in failure alone", async () => {
    const recent = await run({ branch: "gustwork/recent", ended: 3 });
    const fine = await run({ branch: "gustwork/fine", status: "succeeded" });
    const waiting = await run({ branch: "gustwork/waiting", status: "needs_human" });
    const h = host(["main", recent.branch!, fine.branch!, waiting.branch!]);
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.size).toBe(4);
    // The same run is due once the organization's own, shorter period has passed.
    await db.update(organizations).set({ branchCleanupDays: 2 }).where(eq(organizations.id, organizationId));
    expect(await sweep(h)).toMatchObject({ runs: 1, deleted: 1 });
    expect(h.deleted).toEqual([recent.branch]);
  });

  it("never cleans up where the organization, or the install, says never", async () => {
    const r = await run();
    const h = host(["main", r.branch!]);
    expect(await sweep(h, null)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    await db.update(organizations).set({ branchCleanupDays: 0 }).where(eq(organizations.id, organizationId));
    expect(await sweep(h, 14)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.has(r.branch!)).toBe(true);
    expect(await cleanedAt(r.id)).toBeNull();
  });

  it("leaves a branch a newer run continued on", async () => {
    const old = await run({ ended: 30 });
    await run({ status: "succeeded", ended: 25, createdAt: daysAgo(26) });
    const h = host(["main", old.branch!]);
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.has(old.branch!)).toBe(true);
  });

  it("leaves the pull request of a run that succeeded alone when a later run on its branch failed", async () => {
    const fine = await run({ status: "succeeded", ended: 40 });
    await opened(fine.id, 7, fine.branch!);
    const feedback = await run({ blueprint: "address-feedback", ended: 20 });
    const h = host(["main", fine.branch!], { 7: draft(fine.branch!) });
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(h.closed).toEqual([]);
    expect(h.branches.has(fine.branch!)).toBe(true);
    expect(await cleanedAt(feedback.id)).toBeNull();
  });

  it("waits until every failed run on the branch is past the grace period, then sweeps it once", async () => {
    const first = await run({ ended: 40 });
    await opened(first.id, 7, first.branch!);
    await run({ blueprint: "address-feedback", ended: 3 });
    const h = host(["main", first.branch!], { 7: draft(first.branch!) });
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    await db.update(organizations).set({ branchCleanupDays: 2 }).where(eq(organizations.id, organizationId));
    expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
    expect(h.closed).toEqual([7]);
  });

  it("sweeps a run that failed after somebody answered its question", async () => {
    // The run that asked stays `needs_human` for good once it is answered: it is history, not work waiting.
    const asked = await run({ status: "needs_human", ended: 40 });
    await opened(asked.id, 7, asked.branch!);
    const answered = await run({ ended: 30 });
    const h = host(["main", asked.branch!], { 7: draft(asked.branch!) });
    expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
    expect(h.closed).toEqual([7]);
    expect([...h.branches]).toEqual(["main"]);
    expect(await cleanedAt(answered.id)).toBeInstanceOf(Date);
  });

  it("leaves a branch alone while its newest run waits for a person", async () => {
    const first = await run({ ended: 40 });
    await opened(first.id, 7, first.branch!);
    await run({ status: "needs_human", ended: 30 });
    const h = host(["main", first.branch!], { 7: draft(first.branch!) });
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.has(first.branch!)).toBe(true);
  });

  it("skips review runs, whose branch is a change ref", async () => {
    const review = await run({ branch: "refs/pull/479/head", blueprint: "review-pr" });
    let calls = 0;
    const h = host(["main"]);
    const counting = new Proxy(h.forge, { get: (t, k) => (...a: unknown[]) => (calls++, (t as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[k]!(...a)) });
    expect(await cleanUpAbandonedBranches(db, counting, { organizationId, installDays: 14, now: NOW })).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
    expect(calls).toBe(0);
    expect(await cleanedAt(review.id)).toBeNull();
  });

  it("never touches a pull request a person took over, or its branch", async () => {
    const ready = await run({ branch: "gustwork/ready" });
    await opened(ready.id, 7, ready.branch!);
    const reviewed = await run({ branch: "gustwork/reviewed" });
    await opened(reviewed.id, 8, reviewed.branch!);
    const h = host(["main", ready.branch!, reviewed.branch!], {
      7: { ...draft(ready.branch!), draft: false },
      8: { ...draft(reviewed.branch!), review: { state: "changes_requested", by: ["priya"] } },
    });
    expect(await sweep(h)).toEqual({ runs: 2, closed: 0, deleted: 0, failed: 0 });
    expect(h.closed).toEqual([]);
    expect(h.branches.size).toBe(3);
    expect(await audited()).toHaveLength(0);
    // Settled: the branch is the person's now, and no later sweep asks again.
    expect(await cleanedAt(ready.id)).toBeInstanceOf(Date);
  });

  it("leaves a pull request somebody else opened from the branch", async () => {
    const r = await run();
    const h = host(["main", r.branch!], { 31: draft(r.branch!) });
    expect(await sweep(h)).toMatchObject({ closed: 0, deleted: 0 });
    expect(h.branches.has(r.branch!)).toBe(true);
  });

  it("does not delete the head of an open pull request when the host's search misses it", async () => {
    const r = await run();
    await opened(r.id, 7, r.branch!);
    const h = host(["main", r.branch!], { 7: { ...draft(r.branch!), draft: false } });
    h.lagSearch();
    expect(await sweep(h)).toMatchObject({ closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.has(r.branch!)).toBe(true);
  });

  it("leaves a merged pull request's branch to the host", async () => {
    const r = await run();
    await opened(r.id, 7, r.branch!, "merged");
    const h = host(["main", r.branch!], { 7: { ...draft(r.branch!), state: "merged" } });
    expect(await sweep(h)).toEqual({ runs: 1, closed: 0, deleted: 0, failed: 0 });
    expect(h.branches.has(r.branch!)).toBe(true);
  });

  describe("stacks", () => {
    const branch = "gustwork/stack-abc";
    async function stack(states: ("merged" | "in_review" | "failed" | "waiting" | "skipped")[]) {
      const r = await run({ branch, blueprint: "implement-stack" });
      await db.insert(stackItems).values(
        states.map((state, i) => ({
          runId: r.id,
          position: i + 1,
          number: i + 1,
          title: `Step ${i + 1}`,
          branch: `${branch}/pr-${i + 1}`,
          state,
          ...(state === "waiting" || state === "skipped" ? {} : { prNumber: 10 + i + 1, prUrl: `https://github.com/${REPO}/pull/${10 + i + 1}` }),
        })),
      );
      return r;
    }
    const items = async (runId: string) => (await db.select().from(stackItems).where(eq(stackItems.runId, runId))).sort((a, b) => a.position - b.position);

    it("closes the open drafts from the top down and says so on each step", async () => {
      const r = await stack(["merged", "in_review", "failed", "waiting"]);
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], {
        11: { ...draft(`${branch}/pr-1`), state: "merged" },
        12: draft(`${branch}/pr-2`),
        13: draft(`${branch}/pr-3`),
      });
      expect(await sweep(h)).toEqual({ runs: 1, closed: 2, deleted: 2, failed: 0 });
      expect(h.closed).toEqual([13, 12]);
      // The merged step's branch is the host's to delete.
      expect([...h.branches]).toEqual(["main", `${branch}/pr-1`]);
      expect((await items(r.id)).map((i) => [i.state, i.afterClose])).toEqual([
        ["merged", null],
        ["skipped", "done"],
        ["skipped", "done"],
        ["waiting", null],
      ]);
      expect((await items(r.id))[1]!.detail).toContain("Closed by Gustwork");
      expect((await audited())[0]!.data).toMatchObject({ closed: [13, 12], deleted: [`${branch}/pr-3`, `${branch}/pr-2`] });
    });

    it("keeps every step below one a person took over, since it is built on them", async () => {
      const r = await stack(["in_review", "in_review", "in_review"]);
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], {
        11: draft(`${branch}/pr-1`),
        12: { ...draft(`${branch}/pr-2`), draft: false },
        13: draft(`${branch}/pr-3`),
      });
      expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
      expect(h.closed).toEqual([13]);
      expect([...h.branches]).toEqual(["main", `${branch}/pr-1`, `${branch}/pr-2`]);
      expect((await items(r.id)).map((i) => i.state)).toEqual(["in_review", "in_review", "skipped"]);
      expect((await audited())[0]!.data).toMatchObject({
        kept: [
          { branch: `${branch}/pr-2`, pr: 12 },
          { branch: `${branch}/pr-1`, why: `${branch}/pr-2 is built on it` },
        ],
      });
    });
  });

  describe("a failed run on one step of a stack", () => {
    const branch = "gustwork/stack-abc";
    const prs = () => ({ 11: draft(`${branch}/pr-1`), 12: draft(`${branch}/pr-2`), 13: draft(`${branch}/pr-3`) });
    async function stackOf(status: "succeeded" | "failed" | "needs_human", ended: number) {
      const r = await run({ branch, blueprint: "implement-stack", status, ended });
      await db.insert(stackItems).values(
        [1, 2, 3].map((n) => ({ runId: r.id, position: n, number: n, title: `Step ${n}`, branch: `${branch}/pr-${n}`, state: "in_review" as const, prNumber: 10 + n, prUrl: `https://github.com/${REPO}/pull/${10 + n}` })),
      );
      for (const n of [1, 2, 3]) await opened(r.id, 10 + n, `${branch}/pr-${n}`);
      return r;
    }
    const states = async (runId: string) => (await db.select().from(stackItems).where(eq(stackItems.runId, runId))).sort((a, b) => a.position - b.position).map((i) => i.state);

    it("leaves the stack of a run that succeeded alone", async () => {
      const s = await stackOf("succeeded", 40);
      const feedback = await run({ branch: `${branch}/pr-2`, blueprint: "address-feedback", status: "cancelled", ended: 20 });
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], prs());
      expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
      expect(h.closed).toEqual([]);
      expect(h.branches.size).toBe(4);
      expect(await states(s.id)).toEqual(["in_review", "in_review", "in_review"]);
      expect(await cleanedAt(feedback.id)).toBeNull();
      expect(await audited()).toHaveLength(0);
    });

    it("leaves a failed stack alone once a later run succeeded on one of its steps", async () => {
      const s = await stackOf("failed", 40);
      await run({ branch: `${branch}/pr-2`, blueprint: "address-feedback", status: "succeeded", ended: 20 });
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], prs());
      expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
      expect(h.branches.size).toBe(4);
      expect(await cleanedAt(s.id)).toBeNull();
    });

    it("sweeps a stack whose run asked a question and whose continuing run then failed", async () => {
      await stackOf("needs_human", 40);
      const cont = await run({ branch, blueprint: "implement-stack", ended: 30 });
      await db.insert(stackItems).values({ runId: cont.id, position: 1, number: 1, title: "Step 1", branch: `${branch}/pr-1`, state: "in_review", prNumber: 11, prUrl: `https://github.com/${REPO}/pull/11` });
      const h = host(["main", `${branch}/pr-1`], { 11: draft(`${branch}/pr-1`) });
      expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
      expect(h.closed).toEqual([11]);
      expect([...h.branches]).toEqual(["main"]);
      expect(await states(cont.id)).toEqual(["skipped"]);
    });

    it("leaves a failed stack alone while a run on one of its steps waits for a person", async () => {
      const s = await stackOf("failed", 40);
      await run({ branch: `${branch}/pr-2`, blueprint: "address-feedback", status: "needs_human", ended: 30 });
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], prs());
      expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 0 });
      expect(h.branches.size).toBe(4);
      expect(await cleanedAt(s.id)).toBeNull();
    });

    it("lets the failed stack's own run remove the steps, top down", async () => {
      const s = await stackOf("failed", 40);
      const feedback = await run({ branch: `${branch}/pr-2`, blueprint: "address-feedback", ended: 20 });
      const h = host(["main", `${branch}/pr-1`, `${branch}/pr-2`, `${branch}/pr-3`], prs());
      expect(await sweep(h)).toEqual({ runs: 2, closed: 3, deleted: 3, failed: 0 });
      expect(h.closed).toEqual([13, 12, 11]);
      expect(await states(s.id)).toEqual(["skipped", "skipped", "skipped"]);
      // One event, on the stack's run: the run on the step did nothing itself.
      expect((await audited()).map((e) => e.targetId)).toEqual([s.id]);
      expect(await cleanedAt(feedback.id)).toBeInstanceOf(Date);
    });
  });

  it("tries a run again at the next sweep when the code host fails", async () => {
    const r = await run();
    await opened(r.id, 7, r.branch!);
    const h = host(["main", r.branch!], { 7: draft(r.branch!) });
    h.fail();
    expect(await sweep(h)).toEqual({ runs: 0, closed: 0, deleted: 0, failed: 1 });
    expect(await cleanedAt(r.id)).toBeNull();
    expect(await audited()).toHaveLength(0);
    h.fail(false);
    expect(await sweep(h)).toEqual({ runs: 1, closed: 1, deleted: 1, failed: 0 });
  });
});
