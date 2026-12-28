/**
 * "Open agent pull requests awaiting review" (gustwork#214, rules in @gustwork/core review-cap.ts).
 *
 * - At hand-off (`holdForReviewCap`, in the hand-off's transaction): a new implementation run over its
 *   workspace's or its team's cap, or behind hand-offs already waiting there, is saved as a queued run
 *   with `held_for_review_at` set. The claim functions skip it (migration 0055), so no worker starts it.
 * - `releaseHeldHandoffs`, from the worker's tick and after a setting changes: oldest first, each
 *   waiting hand-off that now fits starts. One per freed slot, once, under a per-organization lock.
 * - "Start anyway" (`startHeldHandoff`): someone with the permission clears the hold; the web app audits it.
 *
 * Every function takes a handle scoped to one organization.
 */
import { atReviewCap, REVIEW_CAP_NEXT, reviewCapReason, type ReviewCapScope, type ReviewLoad } from "@gustwork/core";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "./index";
import { messages, pullRequests, runEvents, runs, teams, workspaces } from "./schema";

type Tx = Pick<Db, "select" | "update" | "insert" | "execute">;
type Reader = Pick<Db, "select">;

/** Implementation runs: the hand-offs the cap holds and counts while they open their pull requests. */
export const HANDOFF_BLUEPRINTS = ["implement-plan", "implement-stack"] as const;

/** Pull request states that wait for a person's review: not approved, merged or closed. */
const AWAITING = ["open", "changes_requested"] as const;

/** Serializes holding and releasing within one organization, until the transaction ends. */
const lockCaps = (tx: Pick<Db, "execute">, organizationId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-review-cap:${organizationId}`}))`);

export interface CapScope extends ReviewCapScope {
  workspaceIds: string[];
}

/** The caps that apply to a workspace: its own and its team's, either of which may be off. */
export async function reviewCapScopes(db: Reader, workspaceId: string): Promise<CapScope[]> {
  const [ws] = await db
    .select({ id: workspaces.id, cap: workspaces.reviewCap, teamId: workspaces.teamId, teamCap: teams.reviewCap, teamName: teams.name })
    .from(workspaces)
    .leftJoin(teams, eq(teams.id, workspaces.teamId))
    .where(eq(workspaces.id, workspaceId));
  if (!ws) return [];
  const scopes: CapScope[] = [];
  if (ws.cap !== null && ws.cap !== undefined) scopes.push({ kind: "workspace", cap: ws.cap, workspaceIds: [ws.id] });
  if (ws.teamId && ws.teamCap !== null && ws.teamCap !== undefined) {
    const ids = (await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.teamId, ws.teamId))).map((w) => w.id);
    scopes.push({ kind: "team", cap: ws.teamCap, name: ws.teamName ?? undefined, workspaceIds: ids });
  }
  return scopes;
}

/**
 * What counts against a cap in these workspaces: agent pull requests awaiting review, and hand-offs
 * working (not waiting) that may not have opened theirs yet. `except` leaves one run out (the one being decided on).
 */
export async function reviewLoad(db: Reader, workspaceIds: readonly string[], except?: string): Promise<ReviewLoad> {
  if (!workspaceIds.length) return { prs: [], running: [] };
  // Sequential: `db` may be a transaction, which holds one connection.
  const prs = await db
    .select({ branch: runs.branch, head: pullRequests.head, url: pullRequests.url, repo: pullRequests.repo, number: pullRequests.number, title: pullRequests.title })
    .from(pullRequests)
    .innerJoin(runs, eq(runs.id, pullRequests.runId))
    .where(and(inArray(pullRequests.workspaceId, [...workspaceIds]), inArray(pullRequests.state, [...AWAITING])))
    .orderBy(asc(pullRequests.createdAt));
  const running = await db
    .select({ id: runs.id, branch: runs.branch })
    .from(runs)
    .where(
      and(
        inArray(runs.workspaceId, [...workspaceIds]),
        inArray(runs.blueprint, [...HANDOFF_BLUEPRINTS]),
        or(inArray(runs.status, ["running", "taken_over"]), and(eq(runs.status, "queued"), isNull(runs.heldForReviewAt))),
        except ? ne(runs.id, except) : undefined,
      ),
    );
  return {
    // A stack's pull requests share their run's branch: the stack counts once.
    prs: prs.map((p) => ({ stack: p.branch ?? p.head, url: p.url, repo: p.repo, number: p.number, title: p.title })),
    running: running.map((r) => ({ stack: r.branch ?? r.id, runId: r.id })),
  };
}

export interface ReviewHold {
  scope: CapScope;
  load: ReviewLoad;
  reason: string;
}

/** The first cap that leaves no room for `runId` in its workspace, or null. */
export async function reviewCapHold(db: Reader, workspaceId: string, runId?: string): Promise<ReviewHold | null> {
  for (const scope of await reviewCapScopes(db, workspaceId)) {
    const load = await reviewLoad(db, scope.workspaceIds, runId);
    if (atReviewCap(scope.cap, load)) return { scope, load, reason: reviewCapReason(scope, load) };
  }
  return null;
}

/** Hand-offs waiting in these workspaces, with their workspace. */
const waitingIn = (db: Reader, workspaceIds: readonly string[], except?: string) =>
  db
    .select({ workspaceId: runs.workspaceId })
    .from(runs)
    .where(and(inArray(runs.workspaceId, [...workspaceIds]), eq(runs.status, "queued"), isNotNull(runs.heldForReviewAt), except ? ne(runs.id, except) : undefined));

/** When a cap holds nothing back but earlier hand-offs still wait under it: they start first. */
const BEHIND = "Waiting for review capacity: earlier hand-offs waiting in this workspace start first.";
const BEHIND_TEAM = "Waiting for review capacity: earlier hand-offs waiting in this team's workspaces start first.";

/**
 * Why a new hand-off waits behind earlier ones, or null. Hand-offs waiting in its own workspace always
 * go first. One waiting in another workspace of the team goes first only when its own workspace has
 * room, so it waits on the team's cap; one held by its own workspace's cap is no reason to wait here.
 */
async function behindEarlier(tx: Reader, scopes: readonly CapScope[], run: { id: string; workspaceId: string }): Promise<string | null> {
  const team = scopes.find((s) => s.kind === "team");
  const others = new Set<string>();
  for (const { workspaceId } of await waitingIn(tx, team?.workspaceIds ?? [run.workspaceId], run.id)) {
    if (workspaceId === run.workspaceId) return BEHIND;
    others.add(workspaceId);
  }
  if (!others.size) return null;
  const caps = await tx.select({ id: workspaces.id, cap: workspaces.reviewCap }).from(workspaces).where(inArray(workspaces.id, [...others]));
  for (const w of caps) if (w.cap === null || !atReviewCap(w.cap, await reviewLoad(tx, [w.id]))) return BEHIND_TEAM;
  return null;
}

/**
 * Called in the hand-off's transaction, right after its run was inserted: holds the run when a cap is
 * reached, or when hand-offs are already waiting under one of its caps (first come, first served).
 * Says so in the session and on the run's timeline. Returns why it waits, or null when it starts now.
 */
export async function holdForReviewCap(tx: Tx, run: { id: string; organizationId: string; workspaceId: string; sessionId: string | null }): Promise<string | null> {
  const scopes = await reviewCapScopes(tx, run.workspaceId);
  if (!scopes.length) return null;
  await lockCaps(tx, run.organizationId);
  const hold = await reviewCapHold(tx, run.workspaceId, run.id);
  const reason = hold?.reason ?? (await behindEarlier(tx, scopes, run));
  if (!reason) return null;
  await tx.update(runs).set({ heldForReviewAt: new Date() }).where(eq(runs.id, run.id));
  await tx.insert(runEvents).values({ runId: run.id, event: { type: "handoff.waiting_for_review", reason } });
  if (run.sessionId) await tx.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content: `${reason} ${REVIEW_CAP_NEXT}`, runId: run.id });
  return reason;
}

export interface ReleasedHandoff {
  runId: string;
  sessionId: string | null;
}

/**
 * Starts the waiting hand-offs that now fit, oldest first: one per free slot, each once. A hand-off
 * that still doesn't fit keeps every later one in its workspace waiting behind it. A workspace whose
 * caps were turned off releases all of its own. The caller enqueues each returned run and tells its session.
 */
export async function releaseHeldHandoffs(db: Db): Promise<ReleasedHandoff[]> {
  const orgs = await db.selectDistinct({ id: runs.organizationId }).from(runs).where(and(eq(runs.status, "queued"), isNotNull(runs.heldForReviewAt)));
  const released: ReleasedHandoff[] = [];
  for (const { id: organizationId } of orgs) {
    const mine = await db.transaction(async (tx) => {
      await lockCaps(tx, organizationId);
      const held = await tx
        .select({ id: runs.id, workspaceId: runs.workspaceId, sessionId: runs.sessionId })
        .from(runs)
        .where(and(eq(runs.organizationId, organizationId), eq(runs.status, "queued"), isNotNull(runs.heldForReviewAt)))
        .orderBy(asc(runs.heldForReviewAt), asc(runs.createdAt), asc(runs.id));
      const blocked = new Set<string>();
      const out: ReleasedHandoff[] = [];
      for (const run of held) {
        if (blocked.has(run.workspaceId)) continue;
        if (await reviewCapHold(tx, run.workspaceId, run.id)) {
          blocked.add(run.workspaceId);
          continue;
        }
        const [ok] = await tx
          .update(runs)
          .set({ heldForReviewAt: null })
          .where(and(eq(runs.id, run.id), eq(runs.status, "queued"), isNotNull(runs.heldForReviewAt)))
          .returning({ id: runs.id });
        if (!ok) continue;
        await tx.insert(runEvents).values({ runId: run.id, event: { type: "handoff.review_capacity", message: "Review capacity freed up" } });
        if (run.sessionId) await tx.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content: "Review capacity freed up: the hand-off is starting.", runId: run.id });
        out.push({ runId: run.id, sessionId: run.sessionId });
      }
      return out;
    });
    released.push(...mine);
  }
  return released;
}

/**
 * "Start anyway": clears one waiting hand-off's hold. Returns the run, or null when it isn't waiting
 * any more (it started, or was cancelled). The caller checks the permission and writes the audit event.
 */
export async function startHeldHandoff(tx: Tx, runId: string, by: string, reason: string): Promise<{ id: string; sessionId: string | null; workspaceId: string } | null> {
  const [run] = await tx
    .update(runs)
    .set({ heldForReviewAt: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "queued"), isNotNull(runs.heldForReviewAt)))
    .returning({ id: runs.id, sessionId: runs.sessionId, workspaceId: runs.workspaceId });
  if (!run) return null;
  await tx.insert(runEvents).values({ runId: run.id, event: { type: "handoff.review_cap_override", by, reason } });
  if (run.sessionId) await tx.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content: `${by} started this hand-off over the review cap: ${reason}`, runId: run.id });
  return run;
}

export interface WaitingView {
  reason: string;
  /** The pull requests in the way, oldest first, for links. */
  prs: { url: string; repo: string; number: number; title: string }[];
}

/** For a waiting hand-off's notice: why it waits now, and the pull requests to review to free a slot. */
export async function waitingView(db: Reader, run: { id: string; workspaceId: string; heldForReviewAt: Date | null; status: string }): Promise<WaitingView | null> {
  if (!run.heldForReviewAt || run.status !== "queued") return null;
  const hold = await reviewCapHold(db, run.workspaceId, run.id);
  if (hold) return { reason: hold.reason, prs: hold.load.prs.map(({ url, repo, number, title }) => ({ url, repo, number, title })) };
  return { reason: "Waiting for review capacity: there is room now, or earlier hand-offs start first. It starts within a minute.", prs: [] };
}
