import { ADDRESSING_DETAIL, ADDRESS_BLUEPRINT, addressLimitReason, syncStackState, type PullRequestStatus } from "@gustwork/core";
import { addressHold, messages, organizations, pullRequests, queueAddress, runs, sessions, stackItems, startNextTurn, teamMembers, teams, trackAddressRun, users, workspaces, type AddressRequest } from "@gustwork/db";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { durableRuns } from "../src/durable";
import { testDb, truncateOrganizations } from "./db";

/*
 * Requests to address review feedback on an agent's pull request (#180), against a real Postgres
 * (PGlite by default, see ./db.ts): each request is a queued message in the pull request's
 * session, one run works at a time, the rounds per pull request are capped, and the stack step
 * follows the run.
 */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
let ana: string;
let stackRun: string;
const enqueued: string[] = [];
const enqueue = async (id: string) => void enqueued.push(id);

beforeEach(async () => {
  await db.reset();
  await truncateOrganizations(db);
  enqueued.length = 0;
  const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
  const [u] = await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.com" }).returning();
  ana = u!.id;
  // Ana may hand off in the workspace: she is in the team that owns it.
  const [team] = await db.insert(teams).values({ organizationId: org!.id, name: "Checkout" }).returning();
  await db.insert(teamMembers).values({ organizationId: org!.id, teamId: team!.id, userId: ana });
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", teamId: team!.id }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Refunds", createdBy: ana }).returning();
  sessionId = s!.id;
  // The stack run that opened #12 and #13, finished and waiting for review.
  const [r] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: "implement-stack", status: "succeeded", inputs: {}, model: "m", harness: "auto", branch: "gustwork/refunds-abc", createdBy: ana, finishedAt: new Date() })
    .returning();
  stackRun = r!.id;
  await db.insert(stackItems).values([
    { runId: stackRun, position: 1, number: 1, title: "Add the refund table", branch: "gustwork/refunds-abc/pr-1", state: "changes_requested", prNumber: 12, prUrl: "https://example.com/12" },
    { runId: stackRun, position: 2, number: 2, title: "Refund endpoint", branch: "gustwork/refunds-abc/pr-2", state: "in_review", prNumber: 13, prUrl: "https://example.com/13" },
  ]);
});

const ask = (over: Partial<AddressRequest> = {}) =>
  queueAddress(db, {
    workspaceId,
    sessionId,
    pr: 12,
    branch: "gustwork/refunds-abc/pr-1",
    authorId: ana,
    content: "Address the review feedback on #12.",
    instructions: "",
    providerId: null,
    model: "m",
    environmentId: null,
    ...over,
  });
const step = async (position: number) => (await db.select().from(stackItems).where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, position))))[0]!;
const addressRuns = () => db.select().from(runs).where(and(eq(runs.sessionId, sessionId), eq(runs.blueprint, ADDRESS_BLUEPRINT))).orderBy(asc(runs.createdAt));
const waiting = () => db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")));
const end = (id: string, status: "succeeded" | "failed" | "cancelled" | "needs_human", error: string | null = null) => db.update(runs).set({ status, error, finishedAt: new Date() }).where(eq(runs.id, id));

describe("a request to address review feedback", () => {
  it("becomes one run on the pull request's branch, in the pull request's session", async () => {
    expect(await ask({ instructions: "keep the old column" })).toEqual({ queued: true, round: 1 });
    const runId = await startNextTurn(db, sessionId, enqueue);
    const [run] = await addressRuns();
    expect(run).toMatchObject({ id: runId, blueprint: ADDRESS_BLUEPRINT, status: "queued", branch: "gustwork/refunds-abc/pr-1", createdBy: ana, inputs: { prNumber: 12, instructions: "keep the old column" } });
    expect(enqueued).toEqual([runId]);
    // The request shows in the session as a message from the person who asked.
    const [m] = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.role, "user")));
    expect(m).toMatchObject({ authorId: ana, content: "Address the review feedback on #12.", status: "sent" });
  });

  it("runs in the pull request's own repository when the change spans several (gustwork#213)", async () => {
    // The change's second repository: its own workspace, and a pull request that happens to be #12 too.
    const [home] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    const [client] = await db.insert(workspaces).values({ name: "Client", repo: "acme/client", teamId: home!.teamId }).returning();
    const [leg] = await db
      .insert(runs)
      .values({ workspaceId: client!.id, sessionId, blueprint: "implement-stack", status: "succeeded", inputs: {}, model: "m", harness: "auto", branch: "gustwork/refunds-client", createdBy: ana, finishedAt: new Date() })
      .returning();
    await db.insert(stackItems).values({ runId: leg!.id, position: 1, number: 3, title: "Show refunds", branch: "gustwork/refunds-client/pr-1", state: "changes_requested", prNumber: 12, prUrl: "https://example.com/client/12" });
    const askClient = () => ask({ workspaceId: client!.id, branch: "gustwork/refunds-client/pr-1" });

    expect(await askClient()).toEqual({ queued: true, round: 1 });
    // A request for the other repository's #12 waits behind it, and each pull request has its own count.
    expect(await ask()).toEqual({ queued: true, round: 1 });
    const first = await startNextTurn(db, sessionId, enqueue);
    expect((await addressRuns()).map((r) => ({ workspaceId: r.workspaceId, branch: r.branch }))).toEqual([{ workspaceId: client!.id, branch: "gustwork/refunds-client/pr-1" }]);

    // The step that follows a run is the one of its own pull request, not the one with the same number.
    await end(first!, "needs_human", "CI still fails");
    const second = await startNextTurn(db, sessionId, enqueue);
    expect((await addressRuns()).map((r) => r.workspaceId)).toEqual([client!.id, workspaceId]);
    await end(second!, "failed", "The sandbox stopped");
    await trackAddressRun(db, (await addressRuns())[0]!, "started");
    await trackAddressRun(db, (await addressRuns())[1]!, "started");
    await startNextTurn(db, sessionId, enqueue);
    const [clientStep] = await db.select().from(stackItems).where(eq(stackItems.runId, leg!.id));
    expect(clientStep).toMatchObject({ state: "needs_you", detail: "CI still fails" });
    expect(await step(1)).toMatchObject({ state: "failed", detail: "The sandbox stopped" });
  });

  it("waits in the queue while a run is addressing, and starts when that run ends", async () => {
    await ask();
    const first = await startNextTurn(db, sessionId, enqueue);
    expect(await ask({ pr: 13, branch: "gustwork/refunds-abc/pr-2", content: "Address the review feedback on #13." })).toEqual({ queued: true, round: 1 });
    expect(await startNextTurn(db, sessionId, enqueue)).toBeNull();
    expect(await addressRuns()).toHaveLength(1);
    expect(await waiting()).toHaveLength(1);

    await end(first!, "succeeded");
    const second = await startNextTurn(db, sessionId, enqueue);
    expect(second).not.toBeNull();
    expect((await addressRuns()).map((r) => r.inputs.prNumber)).toEqual([12, 13]);
    expect(await waiting()).toHaveLength(0);
  });

  it("is refused while the stack's own run is working", async () => {
    await db.update(runs).set({ status: "running", finishedAt: null }).where(eq(runs.id, stackRun));
    expect(await ask()).toEqual({ queued: false, busy: true });
    expect(await waiting()).toHaveLength(0);
  });

  it("stops at the limit of rounds: the step needs a person, with the reason", async () => {
    for (const round of [1, 2]) {
      expect(await ask()).toEqual({ queued: true, round });
      const id = await startNextTurn(db, sessionId, enqueue);
      await end(id!, "succeeded");
      await startNextTurn(db, sessionId, enqueue);
    }
    const reason = addressLimitReason(2);
    expect(await ask()).toEqual({ queued: false, limit: true, reason });
    expect(await addressRuns()).toHaveLength(2);
    expect(await waiting()).toHaveLength(0);
    expect(await step(1)).toMatchObject({ state: "needs_you", detail: reason });
    // The other pull request of the stack has its own count.
    expect(await ask({ pr: 13, branch: "gustwork/refunds-abc/pr-2" })).toEqual({ queued: true, round: 1 });
    // The session says why nothing started.
    const notes = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.kind, "event")));
    expect(notes.map((n) => n.content)).toEqual([`Not addressing review feedback on #12 again: ${reason}`]);
  });

  it("counts a request that still waits, not a run that failed or was cancelled", async () => {
    await ask();
    const first = await startNextTurn(db, sessionId, enqueue);
    // Two more while the first works: the second of them is over the limit.
    expect(await ask()).toEqual({ queued: true, round: 2 });
    expect(await ask()).toMatchObject({ queued: false, limit: true });
    // A run at work keeps its step: "Needs you" would hide that an agent is on it.
    await trackAddressRun(db, (await addressRuns())[0]!, "started");
    expect(await ask()).toMatchObject({ queued: false, limit: true });
    expect((await step(1)).state).toBe("implementing");

    await end(first!, "failed", "the sandbox died");
    await db.delete(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")));
    expect(await ask()).toEqual({ queued: true, round: 1 });
  });

  it("counts a run that ended needing a person, unless it stopped to ask a question", async () => {
    // Pushed and answered, then CI stayed red: a round was spent.
    await ask();
    const first = await startNextTurn(db, sessionId, enqueue);
    await end(first!, "needs_human", "CI still failing after 2 rounds");
    await startNextTurn(db, sessionId, enqueue);
    expect(await ask()).toEqual({ queued: true, round: 2 });
    const second = await startNextTurn(db, sessionId, enqueue);
    await end(second!, "needs_human", "CI still failing after 2 rounds");
    await startNextTurn(db, sessionId, enqueue);
    // A pull request the agent can't get green stops at the limit like any other.
    expect(await ask()).toMatchObject({ queued: false, limit: true });
    expect(await addressRuns()).toHaveLength(2);

    // A run that stopped on a question finished no round: the run that continues it counts instead.
    expect(await ask({ pr: 13, branch: "gustwork/refunds-abc/pr-2" })).toEqual({ queued: true, round: 1 });
    const asking = await startNextTurn(db, sessionId, enqueue);
    await db.insert(messages).values({ sessionId, role: "assistant", kind: "question", content: "Keep the old column?", runId: asking! });
    await end(asking!, "needs_human", "Keep the old column?");
    await startNextTurn(db, sessionId, enqueue);
    expect(await ask({ pr: 13, branch: "gustwork/refunds-abc/pr-2" })).toEqual({ queued: true, round: 1 });
  });

  it("honours a different limit", async () => {
    expect(await ask({ maxRounds: 1 })).toEqual({ queued: true, round: 1 });
    expect(await ask({ maxRounds: 1 })).toEqual({ queued: false, limit: true, reason: addressLimitReason(1) });
  });

  it("records its outcome in the same transaction", async () => {
    const seen: unknown[] = [];
    await ask({ record: async (_tx, o) => void seen.push(o) });
    expect(seen).toEqual([{ queued: true, round: 1 }]);
    await expect(ask({ record: async () => Promise.reject(new Error("audit failed")) })).rejects.toThrow("audit failed");
    expect(await waiting()).toHaveLength(1);
  });
});

describe("the stack step of a pull request being addressed", () => {
  const started = async () => {
    await ask();
    const id = await startNextTurn(db, sessionId, enqueue);
    const [run] = await addressRuns();
    expect(await trackAddressRun(db, run!, "started")).toBe(true);
    return id!;
  };

  it("shows the run while it works, and goes back to review when it finishes", async () => {
    const id = await started();
    expect(await step(1)).toMatchObject({ state: "implementing", detail: ADDRESSING_DETAIL });
    expect((await step(2)).state).toBe("in_review");
    await end(id, "succeeded");
    await startNextTurn(db, sessionId, enqueue);
    expect(await step(1)).toMatchObject({ state: "in_review", detail: null });
  });

  it("needs a person when the run does, with the run's reason", async () => {
    const id = await started();
    await end(id, "needs_human", "The branch gustwork/refunds-abc/pr-1 is gone.");
    await startNextTurn(db, sessionId, enqueue);
    expect(await step(1)).toMatchObject({ state: "needs_you", detail: "The branch gustwork/refunds-abc/pr-1 is gone." });
  });

  it("fails with the run, and goes back to review when the run is cancelled", async () => {
    let id = await started();
    await end(id, "failed", "CI still fails");
    await startNextTurn(db, sessionId, enqueue);
    expect(await step(1)).toMatchObject({ state: "failed", detail: "CI still fails" });

    await db.update(stackItems).set({ state: "in_review", detail: null }).where(eq(stackItems.runId, stackRun));
    id = await started();
    await end(id, "cancelled");
    await startNextTurn(db, sessionId, enqueue);
    expect(await step(1)).toMatchObject({ state: "in_review", detail: null });
  });

  it("leaves a step alone that merged, or that another run took over, meanwhile", async () => {
    const id = await started();
    await db.update(stackItems).set({ state: "restacking", detail: "Restacking onto main" }).where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, 1)));
    await end(id, "succeeded");
    await startNextTurn(db, sessionId, enqueue);
    expect(await step(1)).toMatchObject({ state: "restacking", detail: "Restacking onto main" });

    await db.update(stackItems).set({ state: "merged", detail: null }).where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, 1)));
    const [run] = await addressRuns();
    expect(await trackAddressRun(db, run!, "started")).toBe(false);
    expect((await step(1)).state).toBe("merged");
  });

  /* gustwork#456: a worker writes how the run ended, and dies before it brings the step back. Nothing waits in the session, so nobody else would. */
  it("is brought back by the reaper when the worker died right after the run", async () => {
    const id = await started();
    const reap = () => durableRuns({ db, workerId: "reaper", blueprints: new Map(), sandboxes: { list: async () => [], remove: async () => {} }, log: (m) => void logged.push(m), enqueue }).reap();
    const logged: string[] = [];
    const ended = (secondsAgo: number) => db.update(runs).set({ finishedAt: new Date(Date.now() - secondsAgo * 1000) }).where(eq(runs.id, id));
    // Not while the run works, nor right after it: its worker is about to.
    await db.update(runs).set({ status: "running", workerId: "a", heartbeatAt: new Date() }).where(eq(runs.id, id));
    await reap();
    await end(id, "needs_human", "CI still fails");
    await reap();
    expect(await step(1)).toMatchObject({ state: "implementing", detail: ADDRESSING_DETAIL });

    await ended(60);
    await reap();
    expect(await step(1)).toMatchObject({ state: "needs_you", detail: "CI still fails" });
    expect(logged).toHaveLength(1);
    // Once: a step of an older stack run with the same pull request, which nobody looks at any more, doesn't keep it busy.
    const [older] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-stack", status: "succeeded", inputs: {}, model: "m", harness: "auto", createdAt: new Date(0) }).returning();
    await db.insert(stackItems).values({ runId: older!.id, position: 1, number: 1, title: "Add the refund table", branch: "b", state: "implementing", detail: ADDRESSING_DETAIL, prNumber: 12 });
    await reap();
    expect(logged).toHaveLength(1);
  });

  it("does nothing for a pull request outside a stack", async () => {
    await ask({ pr: 99, branch: "gustwork/single-x" });
    await startNextTurn(db, sessionId, enqueue);
    const [run] = await addressRuns();
    expect(await trackAddressRun(db, run!, "started")).toBe(false);
  });

  it("has the review inbox ask about the pull request on its next pass once the run ended, in a stack or not (gustwork#393)", async () => {
    const row = { runId: stackRun, workspaceId, repo: "acme/gustwork", url: "https://example.com/99", title: "Single", base: "main", head: "gustwork/single-x" };
    const syncedAt = new Date("2026-12-01T10:00:00Z");
    await db.insert(pullRequests).values([{ ...row, number: 99, syncedAt }, { ...row, number: 98, syncedAt }, { ...row, number: 97, state: "merged", syncedAt }]);
    const asked = async () => Object.fromEntries((await db.select().from(pullRequests)).map((p) => [p.number, p.syncedAt]));

    for (const pr of [99, 97]) await ask({ pr, branch: "gustwork/single-x" });
    const first = await startNextTurn(db, sessionId, enqueue);
    await trackAddressRun(db, (await addressRuns())[0]!, "started");
    expect(await asked()).toEqual({ 99: syncedAt, 98: syncedAt, 97: syncedAt });
    await end(first!, "succeeded");
    const second = await startNextTurn(db, sessionId, enqueue);
    await end(second!, "succeeded");
    await startNextTurn(db, sessionId, enqueue);
    expect(await asked()).toEqual({ 99: null, 98: syncedAt, 97: syncedAt });
  });
});

describe("a step this flow marked Needs you, under the stack sync", () => {
  const status = (review: PullRequestStatus["review"]): PullRequestStatus => ({ state: "open", review, additions: 1, deletions: 0, base: "main", mergeable: "clean", headSha: "abc" });
  const standing = status({ state: "changes_requested", by: ["priya"] });
  /** One pull request's turn in the worker's `syncStacks`: the same calls and the same update. */
  const sync = async (position: number, pr: PullRequestStatus) => {
    const item = await step(position);
    const next = syncStackState(item.state, pr, undefined, await addressHold(db, workspaceId, item));
    const changed = next.state !== item.state || (next.detail !== undefined && next.detail !== item.detail) || (next.review !== undefined && next.review !== item.review);
    const at = new Date();
    await db
      .update(stackItems)
      .set({ ...next, syncedAt: at, ...(changed ? { updatedAt: at } : {}) })
      .where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, position)));
    return step(position);
  };
  const atLimit = async () => {
    for (const _ of [1, 2]) {
      await ask();
      const id = await startNextTurn(db, sessionId, enqueue);
      await end(id!, "succeeded");
      await startNextTurn(db, sessionId, enqueue);
    }
    await ask();
    return addressLimitReason(2);
  };

  it("keeps the limit's reason while the reviewer's change request stands", async () => {
    const reason = await atLimit();
    // The sync had last seen the step before the review, as it does for a quiet pull request.
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: reason, review: "Changes requested by priya" });
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: reason, review: "Changes requested by priya" });
    // Asking again changes nothing, and the sync after it neither.
    expect(await ask()).toMatchObject({ queued: false, limit: true });
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: reason });
  });

  it("follows the reviewer again once they approve or ask anew, and a merge at any time", async () => {
    const reason = await atLimit();
    await sync(1, standing);
    // Fixed by hand; the push dismissed the review.
    expect(await sync(1, status({ state: "none", by: [] }))).toMatchObject({ state: "needs_you", detail: reason, review: null });
    expect(await sync(1, status({ state: "approved", by: ["priya"] }))).toMatchObject({ state: "approved", detail: null, review: "Approved by priya" });

    await db.update(stackItems).set({ state: "changes_requested", review: "Changes requested by priya" }).where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, 1)));
    await ask();
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: reason });
    expect(await sync(1, { ...standing, state: "merged" })).toMatchObject({ state: "merged", detail: null });
  });

  it("keeps the reason of an address run that ended needing a person", async () => {
    await ask();
    const id = await startNextTurn(db, sessionId, enqueue);
    await trackAddressRun(db, (await addressRuns())[0]!, "started");
    await end(id!, "needs_human", "CI still failing after 2 rounds");
    await startNextTurn(db, sessionId, enqueue);
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: "CI still failing after 2 rounds", review: "Changes requested by priya" });
    expect(await sync(1, standing)).toMatchObject({ state: "needs_you", detail: "CI still failing after 2 rounds" });
  });

  it("moves any other Needs you as before", async () => {
    // A restack that needed a person, on a pull request nobody asked the agent to address.
    await db.update(stackItems).set({ state: "needs_you", detail: "Conflicts while restacking" }).where(and(eq(stackItems.runId, stackRun), eq(stackItems.position, 2)));
    expect(await addressHold(db, workspaceId, await step(2))).toBeNull();
    expect(await sync(2, standing)).toMatchObject({ state: "changes_requested", detail: null });
    // Nor a step in another state, whatever its detail.
    expect(await addressHold(db, workspaceId, await step(2))).toBeNull();
  });
});
