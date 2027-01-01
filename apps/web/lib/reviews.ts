import "server-only";
import {
  assessRisk,
  compareReviews,
  describeRoute,
  inboxStatus,
  isTooLarge,
  needsReview,
  priorityReasons,
  REVIEW_SLA_HOURS,
  sizeOf,
  stackInfo,
  type InboxStatus,
  type ReviewSize,
  type Risk,
  type RouteReason,
} from "@gustwork/core";
import { pullRequests, type AiFixRound, READY_REQUEST_STALE_MS, runs, teamMembers, users } from "@gustwork/db";
import { and, eq, gt, inArray, isNull, notInArray, or } from "drizzle-orm";
import { cache } from "react";
import { inVisibleWorkspaces } from "./access";
import type { CurrentUser } from "./auth";
import { db } from "./db";

/** Hours a PR may wait before it shows "Over SLA" (GUSTWORK_REVIEW_SLA_HOURS, default 4). */
export const slaMs = () => (Number(process.env.GUSTWORK_REVIEW_SLA_HOURS) || REVIEW_SLA_HOURS) * 3_600_000;

export const VIEWS = [
  { key: "mine", label: "Needs your review" },
  { key: "team", label: "Your team" },
  { key: "author", label: "Waiting on author" },
  { key: "approved", label: "Approved by you" },
  { key: "done", label: "Done" },
] as const;
export type View = (typeof VIEWS)[number]["key"];

/** "Mark ready for review" was pressed and the worker hasn't answered yet. A request it never picked up stops counting, so it can be pressed again. */
export const readyPending = (pr: { readyRequestedAt: Date | null }, now = Date.now()) => !!pr.readyRequestedAt && now - pr.readyRequestedAt.getTime() < READY_REQUEST_STALE_MS;

export interface InboxItem {
  id: string;
  runId: string;
  workspaceId: string;
  title: string;
  repo: string;
  number: number;
  url: string;
  status: InboxStatus;
  /** The branch it merges into. */
  base: string;
  /** The code host says it conflicts with `base`. Never set on a merged or closed one. */
  conflicting: boolean;
  /** The code host still holds it as a draft: its reviewers aren't asked there yet. Never set on a merged or closed one. */
  draft: boolean;
  /** "Mark ready for review" is with the worker, and why the host refused the last one. */
  readyPending: boolean;
  readyError: string | null;
  reviewer: { id: string; name: string } | null;
  author: { id: string; name: string } | null;
  requestedBecause: string;
  size: ReviewSize;
  additions: number;
  deletions: number;
  tooLarge: boolean;
  risk: Risk;
  /** Null until a complete AI review is posted (`aiReviewIncomplete`). */
  aiFindings: number | null;
  aiBlocking: number | null;
  aiReview: string | null;
  /** The run's one attempt at the review's blocking findings (gustwork#16). Null: none. */
  aiFixRound: AiFixRound | null;
  stack: { position: number; total: number; next: boolean; blocking: number };
  waitingMs: number;
  overSla: boolean;
  /** Why it ranks where it does. */
  priority: string[];
  snoozedUntil: Date | null;
  syncError: string | null;
  closedAt: Date | null;
}

/** Runs that may still open the rest of their stack. */
const ACTIVE_RUN_STATUSES = ["queued", "running", "taken_over", "needs_human"] as const;

/** Every agent PR still in play (and those closed in the last two weeks), ranked, with the views of the current person. */
export const loadInbox = cache(async (me: CurrentUser) => {
  const since = new Date(Date.now() - 14 * 86_400_000);
  // Only PRs in workspaces the person may open: titles and AI reviews stay with the workspace's team.
  const visible = await inVisibleWorkspaces(pullRequests.workspaceId);
  const [rows, people, memberships] = await Promise.all([
    db
      .select()
      .from(pullRequests)
      .where(and(visible, or(notInArray(pullRequests.state, ["merged", "closed"]), isNull(pullRequests.closedAt), gt(pullRequests.closedAt, since)))),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.organizationId, me.organizationId)),
    db.select().from(teamMembers),
  ]);
  const name = new Map(people.map((p) => [p.id, p.name]));
  const now = Date.now();
  const sla = slaMs();
  // A stack's unopened PRs count only while its run can still open them.
  const stackRuns = [...new Set(rows.filter((r) => r.stackTotal > 1).map((r) => r.runId))];
  const activeRuns = new Set(
    stackRuns.length
      ? (await db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, stackRuns), inArray(runs.status, ACTIVE_RUN_STATUSES)))).map((r) => r.id)
      : [],
  );
  const statuses = rows.map((r) => ({ id: r.id, runId: r.runId, stackPosition: r.stackPosition, stackTotal: r.stackTotal, status: inboxStatus(r), runActive: activeRuns.has(r.runId) }));
  const stacks = stackInfo(statuses);

  const items: InboxItem[] = rows.map((r, i) => {
    const status = statuses[i]!.status;
    const stack = stacks.get(r.id) ?? { next: true, blocking: 0 };
    const risk = assessRisk(r);
    const size = sizeOf(r.additions, r.deletions);
    const waitingMs = now - r.createdAt.getTime();
    const rankable = { blocking: stack.blocking, waitingMs, risk: risk.level, size };
    return {
      id: r.id,
      runId: r.runId,
      workspaceId: r.workspaceId,
      title: r.title,
      repo: r.repo,
      number: r.number,
      url: r.url,
      status,
      base: r.base,
      conflicting: r.conflicting && status !== "done",
      draft: r.draft === true && status !== "done",
      readyPending: readyPending(r, now),
      readyError: r.readyError,
      reviewer: r.reviewerId ? { id: r.reviewerId, name: name.get(r.reviewerId) ?? "Someone" } : null,
      author: r.authorId ? { id: r.authorId, name: name.get(r.authorId) ?? "Someone" } : null,
      requestedBecause: describeRoute(r.routing as RouteReason, r.reviewerId === me.id),
      size,
      additions: r.additions,
      deletions: r.deletions,
      tooLarge: isTooLarge(r.additions, r.deletions),
      risk,
      aiFindings: r.aiFindings,
      aiBlocking: r.aiBlocking,
      aiReview: r.aiReview,
      aiFixRound: r.aiFixRound,
      stack: { position: r.stackPosition, total: r.stackTotal, ...stack },
      waitingMs,
      overSla: needsReview(status) && waitingMs > sla,
      priority: priorityReasons(rankable, sla),
      snoozedUntil: r.snoozedUntil && r.snoozedUntil.getTime() > now ? r.snoozedUntil : null,
      syncError: r.syncError,
      closedAt: r.closedAt,
    };
  });
  const rank = (x: InboxItem) => ({ blocking: x.stack.blocking, waitingMs: x.waitingMs, risk: x.risk.level, size: x.size });
  items.sort((a, b) => compareReviews(rank(a), rank(b), sla));

  const myTeams = new Set(me.teams);
  const teammates = new Set(memberships.filter((m) => myTeams.has(m.teamId)).map((m) => m.userId));
  const mine = (x: InboxItem) => x.reviewer?.id === me.id;
  const involved = (x: InboxItem) => mine(x) || x.author?.id === me.id;
  // Stacks are one row: only the next reviewable PR of a stack is in the review queues.
  const queued = (x: InboxItem) => needsReview(x.status) && x.stack.next;
  const views: Record<View, InboxItem[]> = {
    mine: items.filter((x) => mine(x) && queued(x) && !x.snoozedUntil),
    team: items.filter((x) => queued(x) && (x.reviewer ? teammates.has(x.reviewer.id) || mine(x) : !!x.author && teammates.has(x.author.id))),
    author: items.filter((x) => x.status === "waiting_on_author" && involved(x)),
    approved: items.filter((x) => x.status === "approved" && mine(x)),
    done: items
      .filter((x) => x.status === "done" && involved(x))
      .sort((a, b) => (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0))
      .slice(0, 50),
  };
  return { items, views, snoozed: items.filter((x) => mine(x) && queued(x) && x.snoozedUntil).length };
});

/** The sidebar count: reviews waiting on the current person. */
export async function reviewCount(me: CurrentUser): Promise<number> {
  try {
    return (await loadInbox(me)).views.mine.length;
  } catch {
    // The table may not exist yet on an install that hasn't run its migrations; the sidebar must still render.
    return 0;
  }
}
