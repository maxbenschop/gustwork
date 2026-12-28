import { messages, runs, sessions, stackItems, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { askAfterCloses } from "../src/closed";
import { startRestack } from "../src/restack";
import { testDb } from "./db";

/* Starting a restack after a merge, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
beforeEach(async () => {
  await db.reset();
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Stack" }).returning();
  sessionId = s!.id;
});

async function stackRun(branch = "gustwork/stack-abc", blueprint = "implement-stack") {
  const [run] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint, inputs: { plan: "p" }, model: "m", harness: "auto", branch, status: "succeeded", finishedAt: new Date() })
    .returning();
  await db.insert(stackItems).values([
    { runId: run!.id, position: 1, number: 1, title: "One", branch: `${branch}/pr-1`, state: "merged", prNumber: 7, prUrl: "https://github.com/acme/gustwork/pull/7" },
    { runId: run!.id, position: 2, number: 2, title: "Two", branch: `${branch}/pr-2`, state: "approved", prNumber: 8, prUrl: "https://github.com/acme/gustwork/pull/8", review: "Approved by priya" },
  ]);
  return run!;
}

describe("startRestack", () => {
  it("starts a restack run on the branch that takes the stack over, and says why in the session", async () => {
    const prev = await stackRun();
    const enqueued: string[] = [];
    const id = await startRestack(db, prev.id, [1], async (r) => void enqueued.push(r));
    expect(id).toBeDefined();
    expect(enqueued).toEqual([id]);
    const [run] = await db.select().from(runs).where(eq(runs.id, id!));
    expect(run).toMatchObject({ blueprint: "restack-stack", branch: prev.branch, status: "queued", createdBy: null, sessionId });
    expect((run!.inputs as { stack: unknown[] }).stack).toEqual([
      expect.objectContaining({ position: 1, state: "merged", pr: { number: 7, url: "https://github.com/acme/gustwork/pull/7" } }),
      expect.objectContaining({ position: 2, state: "approved", review: "Approved by priya" }),
    ]);
    const [note] = await db.select().from(messages).where(eq(messages.runId, id!));
    expect(note).toMatchObject({ kind: "event", content: "PR 1 merged on GitHub. Restacking the open PRs above it." });
  });

  it("says it in GitLab's words on GitLab", async () => {
    const prev = await stackRun("gustwork/stack-gitlab");
    const id = await startRestack(db, prev.id, [1], async () => {}, "gitlab");
    const [note] = await db.select().from(messages).where(eq(messages.runId, id!));
    expect(note).toMatchObject({ kind: "event", content: "MR 1 merged on GitLab. Restacking the open MRs above it." });
  });

  it("starts nothing when a newer run already owns the stack", async () => {
    const prev = await stackRun();
    await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-stack", inputs: {}, model: "m", harness: "auto", branch: prev.branch });
    const enqueued: string[] = [];
    expect(await startRestack(db, prev.id, [1], async (r) => void enqueued.push(r))).toBeUndefined();
    expect(enqueued).toEqual([]);
  });

  it("starts one restack when two syncs see the same merge", async () => {
    const prev = await stackRun();
    const enqueued: string[] = [];
    const enqueue = async (r: string) => void enqueued.push(r);
    const results = await Promise.all([startRestack(db, prev.id, [1], enqueue), startRestack(db, prev.id, [1], enqueue)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(enqueued).toHaveLength(1);
    expect((await db.select().from(runs).where(eq(runs.blueprint, "restack-stack"))).length).toBe(1);
  });
});

describe("asking about PRs closed by hand", () => {
  type State = (typeof stackItems.$inferInsert)["state"];
  async function stack(states: State[], afterClose: Record<number, "ask"> = {}) {
    const [run] = await db
      .insert(runs)
      .values({ workspaceId, sessionId, blueprint: "implement-stack", inputs: {}, model: "m", harness: "auto", branch: "gustwork/s", status: "succeeded", finishedAt: new Date() })
      .returning();
    await db.insert(stackItems).values(
      states.map((state, i) => ({ runId: run!.id, position: i + 1, number: i + 1, title: `Step ${i + 1}`, branch: `gustwork/s/pr-${i + 1}`, state, prNumber: 10 + i, afterClose: afterClose[i + 1] ?? null })),
    );
    return run!.id;
  }
  const questions = () => db.select().from(messages).where(eq(messages.kind, "question"));
  const choiceOf = async (runId: string) => (await db.select().from(stackItems).where(eq(stackItems.runId, runId))).sort((a, b) => a.position - b.position).map((i) => i.afterClose);

  it("asks about a closed PR once the pass is in, only while open PRs above it are built on it", async () => {
    const runId = await stack(["in_review", "skipped", "in_review", "approved"]);
    expect(await askAfterCloses(db, runId, [2])).toEqual([2]);
    expect(await choiceOf(runId)).toEqual([null, "ask", null, null]);
    const [q] = await questions();
    expect(q).toMatchObject({ runId, meta: { closedStep: 2 } });
    expect(q!.content).toContain("PRs 3 and 4 are built on its commits");
    // A second worker's pass over the same close asks nothing more.
    expect(await askAfterCloses(db, runId, [2])).toEqual([]);
    expect(await questions()).toHaveLength(1);
  });

  it("asks nothing when the whole stack above was closed in the same pass", async () => {
    const runId = await stack(["in_review", "skipped", "skipped", "skipped"]);
    expect(await askAfterCloses(db, runId, [2, 3, 4])).toEqual([]);
    expect(await questions()).toHaveLength(0);
  });

  it("asks only about the closed PRs that still have open PRs above them", async () => {
    const runId = await stack(["in_review", "skipped", "in_review", "skipped"]);
    expect(await askAfterCloses(db, runId, [2, 4])).toEqual([2]);
  });

  it("withdraws a waiting question once the PRs above it closed too", async () => {
    const runId = await stack(["in_review", "skipped", "skipped"], { 2: "ask" });
    expect(await askAfterCloses(db, runId, [3])).toEqual([]);
    expect(await choiceOf(runId)).toEqual([null, "done", null]);
  });

  it("says the merge's restack stops at a closed PR waiting for an answer", async () => {
    const runId = await stack(["merged", "in_review", "skipped", "in_review"], { 3: "ask" });
    const id = await startRestack(db, runId, [1], async () => {});
    const [note] = await db.select().from(messages).where(eq(messages.runId, id!));
    expect(note!.content).toBe(
      "PR 1 merged on GitHub. Restacking the open PRs above it up to PR 3, which was closed; the PRs above that move once someone says whether they still apply.",
    );
  });
});
