/**
 * Database side of the review inbox: records PRs agents open, routes them with
 * `routeReview` from @gustwork/core, and re-routes them when a reviewer goes away.
 * Used by the worker (new PRs, GitHub sync) and the web app (reassign, away).
 */
import { auditEvent, can, checkWorkspaceAccess, resolveRole, routeReview, SYSTEM_ACTOR, type AuditActor, type BuiltinRole, type Forge, type PullRequestStatus, type ReviewersRequested, type OwnerShare, type Route, type RoutingPerson, type RoutingTeam } from "@gustwork/core";
import { and, count, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { guestsOf } from "./guests";
import { auditEvents, pullRequests, roles, runs, teamMembers, teams, users, workspaces } from "./schema";
import type * as schema from "./schema";

type Db = NodePgDatabase<typeof schema>;

/**
 * Everyone who could review a PR in `workspaceId`, with their current load, and every team
 * with its members. Only active people who may open the workspace and comment are candidates,
 * so a PR is never routed to someone who can't see it.
 */
export async function routingContext(db: Db, workspaceId: string, now = new Date()): Promise<{ people: RoutingPerson[]; teams: RoutingTeam[] }> {
  const [people, loads, teamRows, memberships, custom, [ws], guests] = await Promise.all([
    db.select().from(users).where(eq(users.status, "active")),
    db
      .select({ reviewerId: pullRequests.reviewerId, n: count() })
      .from(pullRequests)
      .where(eq(pullRequests.state, "open"))
      .groupBy(pullRequests.reviewerId),
    db.select().from(teams),
    db.select().from(teamMembers),
    db.select().from(roles),
    db.select({ teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.id, workspaceId)),
    guestsOf(db, workspaceId),
  ]);
  const customRoles = custom.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
  const load = new Map(loads.map((l) => [l.reviewerId, l.n]));
  const mayReview = (u: (typeof people)[number]) => {
    const actor = { id: u.id, name: u.name, role: resolveRole(u.role, customRoles), teams: memberships.filter((m) => m.userId === u.id).map((m) => m.teamId), leads: [] };
    return can(actor, "comment") && checkWorkspaceAccess(actor, { teamId: ws?.teamId ?? null, teamName: null, guests }).allowed;
  };
  return {
    people: people.filter(mayReview).map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      githubLogin: u.githubLogin,
      openReviews: load.get(u.id) ?? 0,
      away: !!u.awayUntil && u.awayUntil > now,
    })),
    teams: teamRows.map((t) => ({ id: t.id, name: t.name, members: memberships.filter((m) => m.teamId === t.id).map((m) => m.userId) })),
  };
}

export interface PrFacts {
  number: number;
  url: string;
  /** The PR was open before this run: a continued run found it for its branch. */
  reused?: boolean;
  title: string;
  base: string;
  head: string;
  headSha: string;
  additions: number;
  deletions: number;
  files: string[];
  owners: OwnerShare[];
  stack: { position: number; total: number };
  /** Who to ask for a review on the code host. */
  reviewers?: string[];
  /** They were asked as the PR opened: it is not a draft. */
  reviewersRequested?: boolean;
  /** Whether the run opened it as a draft. Left out for a reused PR: the row keeps what the sync last saw. */
  draft?: boolean;
}

/**
 * Stores a PR a run opened and, unless it already has one, routes it to a reviewer.
 * A PR seen again (a resumed run reusing it) keeps its review state; only a new row starts "open".
 * A reused PR also keeps its title and author: the continued run renders the title from its own
 * instructions (the question and its answer, after an answer), and whoever answered did not hand the work off.
 */
export async function recordPullRequest(db: Db, runId: string, facts: PrFacts): Promise<void> {
  const [run] = await db
    .select({ workspaceId: runs.workspaceId, createdBy: runs.createdBy, repo: workspaces.repo })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .where(eq(runs.id, runId));
  if (!run) return;
  const values = {
    runId,
    workspaceId: run.workspaceId,
    repo: run.repo,
    number: facts.number,
    url: facts.url,
    title: facts.title,
    base: facts.base,
    head: facts.head,
    headSha: facts.headSha,
    additions: facts.additions,
    deletions: facts.deletions,
    files: facts.files,
    owners: facts.owners,
    stackPosition: facts.stack.position,
    stackTotal: facts.stack.total,
    authorId: run.createdBy,
    reviewers: facts.reviewers ?? [],
    ...(facts.draft === undefined ? {} : { draft: facts.draft }),
  };
  const { title: _title, authorId: _authorId, ...kept } = values;
  const [row] = await db
    .insert(pullRequests)
    // A PR seen again keeps the time its reviewers were asked: they are asked once.
    .values({ ...values, reviewersRequestedAt: facts.reviewersRequested ? new Date() : null })
    .onConflictDoUpdate({ target: [pullRequests.organizationId, pullRequests.repo, pullRequests.number], set: facts.reused ? kept : values })
    .returning();
  if (row && !row.reviewerId) await routePullRequest(db, row.id);
}

/**
 * Asks a PR's reviewers on the code host once the host no longer holds it as a draft: a PR an
 * agent opens is a draft, and a draft is nobody's to review yet. Called with each status the
 * worker's sync reads. Null when there is nothing to ask (no reviewers, asked before, still a
 * draft, closed). The time is written first, so two workers syncing at once ask once; a host
 * that fails gives it back, and the next sync asks again.
 */
export async function requestReadyReviewers(
  db: Db,
  pr: Pick<typeof pullRequests.$inferSelect, "id" | "repo" | "number" | "reviewers" | "reviewersRequestedAt">,
  status: Pick<PullRequestStatus, "state" | "draft">,
  forge: Pick<Forge, "requestReviewers">,
): Promise<ReviewersRequested | null> {
  if (pr.reviewersRequestedAt || !pr.reviewers.length || status.state !== "open" || status.draft !== false) return null;
  const mine = and(eq(pullRequests.id, pr.id), isNull(pullRequests.reviewersRequestedAt));
  const [claimed] = await db.update(pullRequests).set({ reviewersRequestedAt: new Date() }).where(mine).returning({ id: pullRequests.id });
  if (!claimed) return null;
  try {
    return await forge.requestReviewers({ repo: pr.repo, pr: pr.number, reviewers: pr.reviewers });
  } catch (err) {
    await db.update(pullRequests).set({ reviewersRequestedAt: null }).where(eq(pullRequests.id, pr.id));
    throw err;
  }
}

/** How long the worker has to carry out "Mark ready for review" before the next press may ask again. */
export const READY_REQUEST_STALE_MS = 2 * 60_000;

/**
 * "Mark ready for review" (gustwork#204): notes on the PR who asked, for the worker to carry out
 * (`carryOutReady`), since only the worker talks to the code host. False when there is nothing
 * to ask: the PR is merged or closed, the host already holds it as ready, or a request is under way.
 */
export async function requestReady(db: Db, prId: string, userId: string, now = new Date()): Promise<boolean> {
  const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.id, prId));
  if (!pr || pr.state === "merged" || pr.state === "closed" || pr.draft === false) return false;
  if (pr.readyRequestedAt && now.getTime() - pr.readyRequestedAt.getTime() < READY_REQUEST_STALE_MS) return false;
  await db.update(pullRequests).set({ readyRequestedAt: now, readyRequestedBy: userId, readyError: null }).where(eq(pullRequests.id, prId));
  return true;
}

type ReadyRow = Pick<typeof pullRequests.$inferSelect, "id" | "organizationId" | "runId" | "workspaceId" | "repo" | "number" | "url" | "title" | "reviewers" | "reviewersRequestedAt" | "readyRequestedAt" | "readyRequestedBy">;

/** The audit event for a PR that left draft through Gustwork: by `actor`, or by a run when `automatic`. */
function readyAudit(pr: ReadyRow, actor: AuditActor, automatic: boolean) {
  const name = `${pr.repo}#${pr.number}`;
  return auditEvent(
    { action: "pull_request.marked_ready", target: { type: "pull_request", id: name, name }, data: { repo: pr.repo, prNumber: pr.number, url: pr.url, title: pr.title, runId: pr.runId, workspaceId: pr.workspaceId, ...(automatic ? { automatic: true } : {}) } },
    { organizationId: pr.organizationId, actor },
  );
}

/**
 * Carries out a "Mark ready for review" somebody asked for: marks the PR ready on the code host,
 * records it in the audit log under whoever asked, and asks its reviewers. Only this PR: the
 * others of its stack stay drafts. "none" when nothing was asked (or another worker was first).
 * A host that refuses leaves the reason on the PR (`readyError`) and the PR a draft.
 */
export async function carryOutReady(db: Db, pr: ReadyRow, forge: Pick<Forge, "setDraft" | "requestReviewers">): Promise<{ outcome: "none" | "ready" | "failed"; error?: string; reviewers?: ReviewersRequested | null }> {
  if (!pr.readyRequestedAt) return { outcome: "none" };
  const asked = and(eq(pullRequests.id, pr.id), isNotNull(pullRequests.readyRequestedAt));
  try {
    await forge.setDraft({ repo: pr.repo, pr: pr.number, draft: false });
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await db.update(pullRequests).set({ readyRequestedAt: null, readyError: error }).where(asked);
    return { outcome: "failed", error };
  }
  // Whoever clears the request records it, so two workers carrying out the same press write one event.
  // One transaction: an audit event that can't be written leaves the request in place, and the next
  // sync carries it out again (the host has nothing left to change) and records it then.
  const recorded = await db.transaction(async (tx) => {
    const [done] = await tx.update(pullRequests).set({ draft: false, readyRequestedAt: null, readyError: null }).where(asked).returning({ id: pullRequests.id });
    if (!done) return false;
    const [who] = pr.readyRequestedBy ? await tx.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, pr.readyRequestedBy)) : [];
    await tx.insert(auditEvents).values(readyAudit(pr, who ? { id: who.id, name: who.name, kind: "person" } : { id: null, name: "Someone who has since left", kind: "person" }, false));
    return true;
  });
  if (!recorded) return { outcome: "none" };
  // The host asks its own reviewers (the code owners on GitHub); these are the ones Gustwork was told to ask.
  const reviewers = await requestReadyReviewers(db, pr, { state: "open", draft: false }, forge).catch(() => null);
  return { outcome: "ready", reviewers };
}

/**
 * A run marked one of its PRs ready itself (`pr.ready`: the workspace's "Mark ready when CI passes
 * and Gustwork's review has no blocking findings"): the inbox stops calling it a draft, and the
 * audit log says the system did it. Its reviewers are asked by the worker's next sync.
 */
export async function recordReadyByRun(db: Db, runId: string, number: number): Promise<void> {
  const [run] = await db.select({ repo: workspaces.repo }).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(eq(runs.id, runId));
  if (!run) return;
  // One transaction, so the inbox never says "ready" for a change the audit log doesn't have.
  await db.transaction(async (tx) => {
    const [pr] = await tx
      .update(pullRequests)
      .set({ draft: false, readyRequestedAt: null, readyError: null })
      .where(and(eq(pullRequests.repo, run.repo), eq(pullRequests.number, number)))
      .returning();
    if (pr) await tx.insert(auditEvents).values(readyAudit(pr, SYSTEM_ACTOR, true));
  });
}

/** Routes (or re-routes) one PR, skipping `exclude` on top of the usual rules. */
export async function routePullRequest(db: Db, id: string, exclude?: string): Promise<Route | null> {
  const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.id, id));
  if (!pr) return null;
  const ctx = await routingContext(db, pr.workspaceId);
  const people = ctx.people
    // The PR's current reviewer shouldn't count their own PR as load when it is re-routed.
    .map((p) => (p.id === pr.reviewerId && pr.state === "open" ? { ...p, openReviews: p.openReviews - 1 } : p))
    .map((p) => (p.id === exclude ? { ...p, away: true } : p));
  const route = routeReview({ owners: pr.owners, people, teams: ctx.teams, authorId: pr.authorId });
  await db.update(pullRequests).set({ reviewerId: route.reviewerId, routing: route.reason }).where(eq(pullRequests.id, id));
  return route;
}

/** Re-routes every open PR waiting on `userId`, for example when they go away. */
export async function rerouteFrom(db: Db, userId: string): Promise<number> {
  const rows = await db
    .select({ id: pullRequests.id })
    .from(pullRequests)
    .where(and(eq(pullRequests.reviewerId, userId), eq(pullRequests.state, "open")));
  for (const r of rows) await routePullRequest(db, r.id, userId);
  return rows.length;
}

/** Stores the AI review's findings on the PR it was posted to. An incomplete one gets no number of findings: 0 would read as "No issues". */
export async function recordAiReview(db: Db, runId: string, review: { number: number; findings: number; blocking: number; body: string; incomplete?: boolean }): Promise<void> {
  const [run] = await db.select({ repo: workspaces.repo }).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(eq(runs.id, runId));
  if (!run) return;
  await db
    .update(pullRequests)
    // A fix round belongs to the review it answers. The run's own review of its fix is followed by `recordFixRound`.
    .set({ aiFindings: review.incomplete ? null : review.findings, aiBlocking: review.blocking, aiReview: review.body, aiFixRound: null })
    .where(and(eq(pullRequests.repo, run.repo), eq(pullRequests.number, review.number)));
}

/**
 * The run's agent started on the blocking findings of its PR's AI review, or is done with them
 * (gustwork#16). Once done, what is left is what the PR's blocking findings are: a review of the fix
 * that found nothing new is not posted, so it changes no numbers itself.
 */
export async function recordFixRound(db: Db, runId: string, round: { number: number; findings: number; fixed?: number; left?: number }): Promise<void> {
  const [run] = await db.select({ repo: workspaces.repo }).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(eq(runs.id, runId));
  if (!run) return;
  const { findings, fixed, left } = round;
  await db
    .update(pullRequests)
    .set({
      aiFixRound: left === undefined ? { findings } : { findings, fixed, left },
      // Still unknown (null) after a review that couldn't be read.
      ...(left === undefined ? {} : { aiBlocking: left, aiFindings: sql`${pullRequests.aiFindings} - coalesce(${pullRequests.aiBlocking}, 0) + ${left}::int` }),
    })
    .where(and(eq(pullRequests.repo, run.repo), eq(pullRequests.number, round.number)));
}
