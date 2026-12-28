import { RepoUnreachable, type CodeHostKind, type Forge, type PullRequestStatus } from "@gustwork/core";
import { deployments, messages, notifications, organizations, pullRequests, recordDeployment, runs, sessions, stackItems, users, workspaces } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prSync, type PrSyncDeps } from "../src/pr-sync";
import { testDb } from "./db";

/* Agent pull requests kept in step with the code host, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
beforeEach(async () => {
  await db.reset();
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning())[0]!.id;
  sessionId = (await db.insert(sessions).values({ workspaceId, title: "Stack" }).returning())[0]!.id;
});

const status = (over: Partial<PullRequestStatus> = {}): PullRequestStatus => ({
  state: "open",
  review: { state: "none", by: [] },
  additions: 3,
  deletions: 1,
  base: "main",
  mergeable: "clean",
  headSha: "abc123",
  ...over,
});

type Says = PullRequestStatus | (() => Promise<PullRequestStatus>);

/** A code host whose PRs say what `prs` says; a PR missing from it throws `missing`. `now` is the worker's clock, `more` what else the host does. */
function make(prs: Record<number, Says>, missing: Error = new Error("Not Found"), now?: () => number, more: Partial<Forge> = {}) {
  const asked: { host: CodeHostKind; pr: number }[] = [];
  const enqueued: string[] = [];
  const forge = (host: CodeHostKind = "github") =>
    ({
      kind: host,
      pullRequestStatus: async ({ pr }: { pr: number }) => {
        asked.push({ host, pr });
        const s = prs[pr];
        if (!s) throw missing;
        return typeof s === "function" ? s() : s;
      },
      postReview: async () => {},
      requestReviewers: async () => ({ requested: [], problems: [] }),
      ...more,
    }) as unknown as Forge;
  const hosts: PrSyncDeps["hosts"] = {
    kind: () => "github",
    hostOf: (ws) => (ws.codeHost as CodeHostKind | null) ?? "github",
    syncForge: forge,
  };
  const sync = prSync({ db, hosts, enqueueRun: async (id) => void enqueued.push(id), log: { log: () => {}, warn: () => {}, error: () => {} }, now });
  return { sync, asked, enqueued };
}

/** A finished stack run with two open PRs, #7 below #8. */
async function stack() {
  const [run] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: "implement-stack", inputs: { plan: "p" }, model: "m", harness: "auto", branch: "gustwork/stack", status: "succeeded", finishedAt: new Date() })
    .returning();
  await db.insert(stackItems).values([
    { runId: run!.id, position: 1, number: 1, title: "One", branch: "gustwork/stack/pr-1", state: "in_review", prNumber: 7 },
    { runId: run!.id, position: 2, number: 2, title: "Two", branch: "gustwork/stack/pr-2", state: "in_review", prNumber: 8 },
  ]);
  return run!;
}
const items = (runId: string) => db.select().from(stackItems).where(eq(stackItems.runId, runId)).orderBy(asc(stackItems.position));

/** A pull request in the review inbox. */
async function pr(number: number, values: Partial<typeof pullRequests.$inferInsert> = {}) {
  const [run] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-plan", inputs: {}, model: "m", harness: "auto", status: "succeeded", finishedAt: new Date() }).returning();
  const [row] = await db
    .insert(pullRequests)
    .values({ runId: run!.id, workspaceId, repo: "acme/gustwork", number, url: `https://gitlab.com/acme/gustwork/-/merge_requests/${number}`, title: "Fix", base: "main", head: `gustwork/${number}`, ...values })
    .returning();
  return row!;
}
const row = async (id: string) => (await db.select().from(pullRequests).where(eq(pullRequests.id, id)))[0]!;

describe("syncStacks", () => {
  it("moves a merged PR to merged and restacks the open PRs above it", async () => {
    const run = await stack();
    const { sync, enqueued } = make({ 7: status({ state: "merged" }), 8: status({ review: { state: "approved", by: ["priya"] } }) });
    await sync.syncStacks();
    const [one, two] = await items(run.id);
    expect(one).toMatchObject({ state: "merged", syncError: null, added: 3, removed: 1 });
    expect(one!.syncedAt).toBeInstanceOf(Date);
    expect(two).toMatchObject({ state: "approved", review: "Approved by priya" });
    const [restack] = await db.select().from(runs).where(eq(runs.blueprint, "restack-stack"));
    expect(restack).toMatchObject({ branch: "gustwork/stack", sessionId });
    expect(enqueued).toEqual([restack!.id]);
  });

  it("moves a PR closed without merging to skipped, and starts no restack", async () => {
    const run = await stack();
    const { sync, enqueued } = make({ 7: status(), 8: status({ state: "closed" }) });
    await sync.syncStacks();
    const [one, two] = await items(run.id);
    expect(one!.state).toBe("in_review");
    expect(two).toMatchObject({ state: "skipped", detail: "Closed on GitHub without merging" });
    expect(enqueued).toEqual([]);
  });

  it("records why the code host couldn't be asked, and when it can't see the repository at all", async () => {
    const run = await stack();
    const { sync } = make({ 8: status() }, new RepoUnreachable("acme/gustwork", "The GitHub App can't see acme/gustwork"));
    await sync.syncStacks();
    const [one, two] = await items(run.id);
    expect(one).toMatchObject({ state: "in_review", syncError: "The GitHub App can't see acme/gustwork" });
    expect(one!.noAccessAt).toBeInstanceOf(Date);
    expect(two).toMatchObject({ syncError: null, noAccessAt: null });
  });

  it("leaves a run that a newer run on the same branch continued", async () => {
    await stack();
    await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-stack", inputs: {}, model: "m", harness: "auto", branch: "gustwork/stack", status: "succeeded", finishedAt: new Date() });
    const { sync, asked } = make({ 7: status({ state: "merged" }), 8: status() });
    await sync.syncStacks();
    expect(asked).toEqual([]);
  });
});

describe("syncReviews", () => {
  it("updates review state, head and size from the workspace's code host, and records a sync error", async () => {
    await db.update(workspaces).set({ codeHost: "gitlab" }).where(eq(workspaces.id, workspaceId));
    const approved = await pr(1);
    const merged = await pr(2);
    const broken = await pr(3);
    const mergedAt = new Date("2026-12-01T10:00:00Z");
    const { sync, asked } = make({ 1: status({ review: { state: "approved", by: ["ana"] }, headSha: "def456", approvedSha: "def456", additions: 20, deletions: 5 }), 2: status({ state: "merged", mergedAt, closedAt: mergedAt }) }, new Error("502 Bad Gateway"));
    await sync.syncReviews();
    expect(asked.every((a) => a.host === "gitlab")).toBe(true);
    expect(await row(approved.id)).toMatchObject({ state: "approved", headSha: "def456", approvedSha: "def456", additions: 20, deletions: 5, syncError: null, closedAt: null });
    expect(await row(merged.id)).toMatchObject({ state: "merged", mergedAt, closedAt: mergedAt });
    const failed = await row(broken.id);
    expect(failed).toMatchObject({ state: "open", syncError: "502 Bad Gateway" });
    expect(failed.syncedAt).toBeInstanceOf(Date);
  });

  describe("the merge commit, which deploy reports are matched by", () => {
    const sha = "c".repeat(40);
    const merged = status({ state: "merged", mergeSha: sha, mergedAt: new Date("2026-12-01T10:00:00Z") });
    const org = async () => (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
    const report = async (status: "success" | "failure") =>
      recordDeployment(db, await org(), { repo: "acme/gustwork", sha, environment: "production", status, url: null, logUrl: null, description: null, externalId: null, pr: null }, "api");

    it("is recorded, so a later report that gives only the commit matches the run", async () => {
      const p = await pr(1);
      await make({ 1: merged }).sync.syncReviews();
      expect(await row(p.id)).toMatchObject({ state: "merged", mergeSha: sha, mergedAt: merged.mergedAt });
      expect(await report("success")).toMatchObject({ recorded: true, runId: p.runId });
    });

    it("attaches a deploy reported before the merge was noticed, and tells people once that it failed", async () => {
      const p = await pr(1);
      const [sam] = await db.insert(users).values({ organizationId: await org(), name: "Sam", email: `sam-${p.id}@example.com`, role: "admin" }).returning();
      await db.update(runs).set({ createdBy: sam!.id }).where(eq(runs.id, p.runId));
      expect(await report("failure")).toMatchObject({ recorded: true, runId: null });
      const { sync } = make({ 1: merged });
      await sync.syncReviews();
      await sync.syncReviews();
      expect(await db.select().from(deployments)).toMatchObject([{ pullRequestId: p.id, runId: p.runId }]);
      expect((await db.select().from(runs).where(eq(runs.id, p.runId)))[0]!.deployStatus).toBe("failure");
      expect(await db.select().from(messages).where(eq(messages.sessionId, sessionId))).toHaveLength(1);
      expect(await db.select().from(notifications).where(eq(notifications.userId, sam!.id))).toMatchObject([{ event: "deploy_failed", runId: p.runId }]);
    });

    it("stays empty when the code host doesn't give it, or the PR closed without merging", async () => {
      const unknown = await pr(1);
      const closed = await pr(2);
      await make({ 1: status({ state: "merged", mergeSha: null }), 2: status({ state: "closed" }) }).sync.syncReviews();
      expect(await row(unknown.id)).toMatchObject({ state: "merged", mergeSha: null });
      expect(await row(closed.id)).toMatchObject({ state: "closed", mergeSha: null });
    });
  });

  it("asks only about open PRs, not merged ones", async () => {
    await pr(1, { state: "merged" });
    const open = await pr(2);
    const { sync, asked } = make({ 2: status() });
    await sync.syncReviews();
    expect(asked.map((a) => a.pr)).toEqual([2]);
    expect((await row(open.id)).state).toBe("open");
  });
});

describe("a code host that allows few requests an hour (gustwork#393)", () => {
  const MINUTE = 60_000;
  const start = Date.now();
  let clock = start;
  beforeEach(async () => {
    clock = start;
    await db.update(workspaces).set({ codeHost: "bitbucket" }).where(eq(workspaces.id, workspaceId));
  });
  const ago = (minutes: number) => new Date(clock - minutes * MINUTE);
  const bitbucket = (prs: Record<number, Says>, missing?: Error, more?: Partial<Forge>) => make(prs, missing, () => clock, more);
  /** One pass of the inbox a minute, as the worker's schedule has it. How often each pass asked. */
  async function passes(sync: ReturnType<typeof make>["sync"], asked: unknown[], minutes: number) {
    const counts: number[] = [];
    for (let i = 0; i < minutes; i++) {
      const before = asked.length;
      await sync.syncReviews();
      counts.push(asked.length - before);
      clock += MINUTE;
    }
    return counts;
  }

  it.each([
    ["every minute while something happened within the hour", 5, 10, 10],
    ["every 5 minutes after that", 2 * 60, 30, 6],
    ["every 30 minutes after a day", 2 * 24 * 60, 60, 2],
  ])("is asked about a pull request %s", async (_, quietFor, minutes, times) => {
    await pr(1);
    const { sync, asked } = bitbucket({ 1: status({ quietSince: ago(quietFor), draft: true }) });
    expect((await passes(sync, asked, minutes)).reduce((a, b) => a + b)).toBe(times);
  });

  it("doesn't slow the others down: a host that doesn't say since when nothing happened is asked on every pass", async () => {
    await pr(1);
    const { sync, asked } = bitbucket({ 1: status({ draft: true }) });
    expect(await passes(sync, asked, 10)).toEqual(Array(10).fill(1));
  });

  it.each<[string, () => Partial<typeof pullRequests.$inferInsert>]>([
    ["a run pushed to it", () => ({ headSha: "def456" })],
    ["a run marked it ready", () => ({ draft: false })],
    ["somebody asked to mark it ready", () => ({ readyRequestedAt: new Date(clock) })],
    ["a run that addressed its feedback ended", () => ({ syncedAt: null })],
  ])("is asked on the next pass once %s", async (_, change) => {
    const p = await pr(1);
    const { sync, asked } = bitbucket({ 1: status({ quietSince: ago(3 * 24 * 60), draft: true }) });
    expect(await passes(sync, asked, 3)).toEqual([1, 0, 0]);
    await db.update(pullRequests).set(change()).where(eq(pullRequests.id, p.id));
    expect(await passes(sync, asked, 1)).toEqual([1]);
    // Also when the last answer is only seconds old.
    clock -= MINUTE - 5_000;
    await db.update(pullRequests).set(change()).where(eq(pullRequests.id, p.id));
    expect(await passes(sync, asked, 1)).toEqual([1]);
  });

  it("is asked again on every pass after a failure, until it answers", async () => {
    const p = await pr(1);
    const answer = status({ quietSince: ago(3 * 24 * 60) });
    const prs: Record<number, Says> = { 1: answer };
    const { sync, asked } = bitbucket(prs, new Error("429 Too Many Requests"));
    await passes(sync, asked, 30);
    delete prs[1];
    expect(await passes(sync, asked, 3)).toEqual([1, 1, 1]);
    expect((await row(p.id)).syncError).toBe("429 Too Many Requests");
    prs[1] = answer;
    expect(await passes(sync, asked, 3)).toEqual([1, 0, 0]);
    expect((await row(p.id)).syncError).toBeNull();
  });

  it("is asked again on the next pass when its reviewers couldn't be asked", async () => {
    const p = await pr(1, { reviewers: ["priya"] });
    let fails = 2;
    const requestReviewers = async () => {
      if (fails-- > 0) throw new Error("503 Service Unavailable");
      return { requested: ["priya"], problems: [] };
    };
    const { sync, asked } = bitbucket({ 1: status({ quietSince: ago(3 * 24 * 60), draft: false }) }, undefined, { requestReviewers });
    expect(await passes(sync, asked, 5)).toEqual([1, 1, 1, 0, 0]);
    expect(await row(p.id)).toMatchObject({ syncError: null, reviewersRequestedAt: expect.any(Date) });
  });

  it("answers once for the stack and the inbox in the same minute", async () => {
    await stack();
    await pr(7);
    await pr(8);
    const { sync, asked } = bitbucket({ 7: status({ quietSince: ago(1) }), 8: status({ quietSince: ago(1) }) });
    const askedNow = () => asked.splice(0).map((a) => a.pr).sort();
    await sync.syncReviews();
    askedNow();
    // The two jobs start together; one may also come a little later.
    clock += MINUTE;
    await Promise.all([sync.syncStacks(), sync.syncReviews()]);
    expect(askedNow()).toEqual([7, 8]);
    clock += MINUTE;
    await sync.syncStacks();
    clock += 5_000;
    await sync.syncReviews();
    expect(askedNow()).toEqual([7, 8]);
  });

  it("keeps no other pull request waiting behind the quiet ones", async () => {
    const quiet = Array.from({ length: 101 }, (_, i) => i + 1);
    const { runId } = await pr(1);
    await db.insert(pullRequests).values(quiet.slice(1).map((number) => ({ runId, workspaceId, repo: "acme/gustwork", number, url: "", title: "Fix", base: "main", head: `gustwork/${number}` })));
    const { sync, asked } = bitbucket(Object.fromEntries([...quiet.map((n) => [n, status({ quietSince: ago(3 * 24 * 60) })] as const), [500, status({ quietSince: ago(1) })]]));
    expect(await passes(sync, asked, 3)).toEqual([100, 1, 0]);
    await pr(500, { syncedAt: new Date(clock) });
    expect(await passes(sync, asked, 3)).toEqual([1, 1, 1]);
    expect(asked.slice(-3)).toEqual(Array(3).fill({ host: "bitbucket", pr: 500 }));
  });

  it("doesn't undo what changed here while it answered, and asks again", async () => {
    const p = await pr(1, { headSha: "abc123", draft: true, syncedAt: ago(1) });
    const prs: Record<number, Says> = {
      1: async () => {
        // The host answered, and before that is written down a run pushes and marks the pull request ready.
        await db.update(pullRequests).set({ headSha: "def456", draft: false }).where(eq(pullRequests.id, p.id));
        return status({ quietSince: ago(3 * 24 * 60), draft: true });
      },
    };
    const { sync, asked } = bitbucket(prs);
    await passes(sync, asked, 1);
    expect(await row(p.id)).toMatchObject({ headSha: "def456", draft: false });
    prs[1] = status({ quietSince: ago(0), headSha: "def456", draft: false, additions: 9 });
    expect(await passes(sync, asked, 1)).toEqual([1]);
    expect(await row(p.id)).toMatchObject({ headSha: "def456", draft: false, additions: 9 });
  });
});

describe("workspaceHosts", () => {
  it("names each workspace's code host, once per workspace", async () => {
    const [lab] = await db.insert(workspaces).values({ name: "Lab", repo: "acme/lab", codeHost: "gitlab" }).returning();
    const hosts = await make({}).sync.workspaceHosts([workspaceId, lab!.id, lab!.id]);
    expect([...hosts]).toEqual(expect.arrayContaining([[workspaceId, "github"], [lab!.id, "gitlab"]]));
    expect(hosts.size).toBe(2);
    expect(await make({}).sync.workspaceHosts([])).toEqual(new Map());
  });
});

