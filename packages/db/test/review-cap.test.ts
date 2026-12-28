/**
 * gustwork#214: a cap on open agent pull requests awaiting review, per workspace and per team.
 * On PGlite with the real migrations, so the claim functions (0055) are the ones workers call.
 */
import type { PGlite } from "@electric-sql/pglite";
import { and, eq, inArray } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/index";
import { claimableRuns, claimNextRun } from "../src/limits";
import { holdForReviewCap, releaseHeldHandoffs, startHeldHandoff, waitingView } from "../src/review-cap";
import * as schema from "../src/schema";
import { runStats } from "../src/status";
import { migratedPglite, pglitePool, pgliteSystemDb } from "../src/testing";

describe("review cap (Postgres)", { timeout: 60_000 }, () => {
  let pg: PGlite;
  let db: Db;
  let org: string;
  let session: string;
  let n = 0;

  const workspace = async (reviewCap: number | null, teamId: string | null = null) =>
    (await db.insert(schema.workspaces).values({ organizationId: org, name: `app-${++n}`, repo: "acme/app", reviewCap, teamId }).returning())[0]!.id;
  const team = async (reviewCap: number | null) => (await db.insert(schema.teams).values({ organizationId: org, name: `team-${++n}`, reviewCap }).returning())[0]!.id;
  const run = async (workspaceId: string, status: schema.RunStatus, blueprint = "implement-plan") =>
    (
      await db
        .insert(schema.runs)
        .values({ organizationId: org, workspaceId, sessionId: session, blueprint, model: "m", harness: "auto", status, branch: `gustwork/b-${++n}`, createdAt: new Date(Date.now() + n) })
        .returning()
    )[0]!;
  /** A finished hand-off with one open pull request (or a stack of `size`). */
  const openPr = async (workspaceId: string, size = 1, state: (typeof schema.PR_REVIEW_STATES)[number] = "open") => {
    const r = await run(workspaceId, "succeeded", size > 1 ? "implement-stack" : "implement-plan");
    const ids: string[] = [];
    for (let i = 1; i <= size; i++) {
      const [p] = await db
        .insert(schema.pullRequests)
        .values({ organizationId: org, runId: r.id, workspaceId, repo: "acme/app", number: ++n, url: `https://github.com/acme/app/pull/${n}`, title: `PR ${n}`, base: "main", head: `${r.branch}/pr-${i}`, state, stackPosition: i, stackTotal: size })
        .returning();
      ids.push(p!.id);
    }
    return ids;
  };
  /** A new hand-off, as `handOffFor` makes it: the run, then the hold in the same transaction. */
  const handOff = async (workspaceId: string) =>
    db.transaction(async (tx) => {
      const r = (await tx.insert(schema.runs).values({ organizationId: org, workspaceId, sessionId: session, blueprint: "implement-plan", model: "m", harness: "auto", branch: `gustwork/h-${++n}`, createdAt: new Date(Date.now() + n) }).returning())[0]!;
      return { id: r.id, waiting: await holdForReviewCap(tx, r) };
    });
  const held = async (id: string) => !!(await db.select({ at: schema.runs.heldForReviewAt }).from(schema.runs).where(eq(schema.runs.id, id)))[0]!.at;
  const setPr = (id: string, state: (typeof schema.PR_REVIEW_STATES)[number]) => db.update(schema.pullRequests).set({ state }).where(eq(schema.pullRequests.id, id));

  beforeAll(async () => {
    pg = await migratedPglite();
    db = pgliteSystemDb(pg);
    org = (await db.insert(schema.organizations).values({ name: "Acme", slug: "acme" }).returning())[0]!.id;
  });
  beforeEach(async () => {
    // Each test sees only its own runs and pull requests.
    await db.update(schema.runs).set({ status: "cancelled", heldForReviewAt: null }).where(inArray(schema.runs.status, ["queued", "running", "taken_over"]));
    await db.update(schema.pullRequests).set({ state: "merged" });
    const ws = (await db.insert(schema.workspaces).values({ organizationId: org, name: "s", repo: "acme/s" }).returning())[0]!.id;
    session = (await db.insert(schema.sessions).values({ workspaceId: ws, title: "s", organizationId: org }).returning())[0]!.id;
  });

  it("with a cap of 3 and 3 open agent pull requests, a fourth hand-off waits and says why", async () => {
    const ws = await workspace(3);
    await openPr(ws);
    await openPr(ws, 3); // A stack counts once.
    await openPr(ws);
    await openPr(ws, 1, "approved"); // Approved: not awaiting review.
    const fourth = await handOff(ws);
    expect(fourth.waiting).toBe("Waiting for review capacity: 3 agent pull requests are open in this workspace (the cap is 3).");
    expect(await held(fourth.id)).toBe(true);
    const said = await db.select().from(schema.messages).where(and(eq(schema.messages.runId, fourth.id), eq(schema.messages.kind, "event")));
    expect(said.map((m) => m.content)).toEqual([expect.stringMatching(/^Waiting for review capacity: 3 agent .* It starts by itself when one is merged, closed or approved\.$/)]);
    const view = await waitingView(db, (await db.select().from(schema.runs).where(eq(schema.runs.id, fourth.id)))[0]!);
    expect(view?.prs).toHaveLength(5);
    // No worker claims it.
    expect(await claimableRuns(db, 50, { plans: false })).not.toContain(fourth.id);
    expect(await claimNextRun("w1", fourth.id, pglitePool(pg), { plans: false })).toBeNull();
    // It waits for people, not for a worker: the queue-age metric (and its alert) leaves it out.
    await db.update(schema.runs).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.runs.id, fourth.id));
    const stats = await runStats(db as never);
    expect(stats.queued).toBe(1);
    expect(stats.oldestQueuedSeconds).toBe(0);
  });

  it("counts hand-offs still opening their pull request, so a burst can't slip under the cap", async () => {
    const ws = await workspace(2);
    const a = await handOff(ws);
    const b = await handOff(ws);
    const c = await handOff(ws);
    expect([a.waiting, b.waiting]).toEqual([null, null]);
    expect(c.waiting).toBe("Waiting for review capacity: 0 agent pull requests are open and 2 hand-offs are opening one in this workspace (the cap is 2).");
  });

  it("approving or merging one starts the oldest waiting hand-off, once", async () => {
    const ws = await workspace(1);
    const [pr] = await openPr(ws);
    const first = await handOff(ws);
    const second = await handOff(ws);
    expect(await releaseHeldHandoffs(db)).toEqual([]);
    await setPr(pr!, "approved");
    expect(await releaseHeldHandoffs(db)).toEqual([{ runId: first.id, sessionId: session }]);
    // The started one now holds the slot: nothing more starts, however often it is asked.
    expect(await releaseHeldHandoffs(db)).toEqual([]);
    expect(await held(first.id)).toBe(false);
    expect(await held(second.id)).toBe(true);
    expect(await claimableRuns(db, 50, { plans: false })).toContain(first.id);
    // A newcomer waits behind the one already waiting, even once there is room.
    await db.update(schema.runs).set({ status: "succeeded" }).where(eq(schema.runs.id, first.id));
    const third = await handOff(ws);
    expect(third.waiting).toMatch(/^Waiting for review capacity/);
    expect(await releaseHeldHandoffs(db)).toEqual([{ runId: second.id, sessionId: session }]);
    expect(await held(third.id)).toBe(true);
  });

  it("turning the setting off releases everything waiting", async () => {
    const ws = await workspace(1);
    await openPr(ws);
    const waiting = [await handOff(ws), await handOff(ws), await handOff(ws)];
    expect(waiting.every((w) => w.waiting)).toBe(true);
    await db.update(schema.workspaces).set({ reviewCap: null }).where(eq(schema.workspaces.id, ws));
    expect((await releaseHeldHandoffs(db)).map((r) => r.runId)).toEqual(waiting.map((w) => w.id));
  });

  it("a team's cap counts across its workspaces", async () => {
    const t = await team(2);
    const a = await workspace(null, t);
    const b = await workspace(null, t);
    await openPr(a);
    await openPr(b);
    expect((await handOff(a)).waiting).toMatch(/across the team-\d+ team's workspaces \(the cap is 2\)/);
    // A workspace of another team isn't held.
    expect((await handOff(await workspace(null))).waiting).toBeNull();
  });

  it("a hand-off held by its own workspace's cap doesn't hold one in another workspace of the team", async () => {
    const t = await team(5);
    const w1 = await workspace(1, t);
    const w2 = await workspace(null, t);
    await openPr(w1);
    expect((await handOff(w1)).waiting).toMatch(/in this workspace \(the cap is 1\)/);
    // Neither W2 nor the team is at its cap: it starts.
    expect((await handOff(w2)).waiting).toBeNull();
  });

  it("a hand-off waiting on the team's cap goes first across the team's workspaces, and says so", async () => {
    const t = await team(1);
    const w1 = await workspace(null, t);
    const w2 = await workspace(null, t);
    const [pr] = await openPr(w1);
    const first = await handOff(w1);
    expect(first.waiting).toMatch(/across the team-\d+ team's workspaces/);
    await setPr(pr!, "approved");
    // A slot is free, but the hand-off already waiting in W1 gets it first.
    const second = await handOff(w2);
    expect(second.waiting).toBe("Waiting for review capacity: earlier hand-offs waiting in this team's workspaces start first.");
    expect((await releaseHeldHandoffs(db)).map((r) => r.runId)).toEqual([first.id]);
  });

  it("starting one anyway clears its hold and says who and why", async () => {
    const ws = await workspace(1);
    await openPr(ws);
    const w = await handOff(ws);
    const started = await db.transaction((tx) => startHeldHandoff(tx, w.id, "Ana", "Fix for a production incident"));
    expect(started?.id).toBe(w.id);
    expect(await held(w.id)).toBe(false);
    const events = await db.select().from(schema.runEvents).where(eq(schema.runEvents.runId, w.id));
    expect(events.map((e) => e.event)).toContainEqual({ type: "handoff.review_cap_override", by: "Ana", reason: "Fix for a production incident" });
    // Only once: it isn't waiting any more.
    expect(await db.transaction((tx) => startHeldHandoff(tx, w.id, "Ana", "again"))).toBeNull();
  });

  it("is off by default", async () => {
    const ws = await workspace(null);
    for (let i = 0; i < 5; i++) await openPr(ws);
    expect((await handOff(ws)).waiting).toBeNull();
  });
});
