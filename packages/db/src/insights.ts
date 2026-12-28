/**
 * The rows behind Insights (docs/insights.md): runs, agent PRs, activity and plans in a time range,
 * for some workspaces. The numbers are computed from them by `computeInsights` in @gustwork/core.
 * Works on a scoped handle: only the current organization's rows are seen.
 */
import { DAY_MS, sandboxCostUsd, type BacklogPr, type FollowUpCandidate, type InsightActivity, type InsightPlanEvent, type InsightPr, type InsightRun, type InsightsData } from "@gustwork/core";
import { and, eq, gte, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./index";
import { messages, modelCalls, planReviews, plans, planVersions, pullRequests, runEvents, runs, sessions, takeovers, workspaces } from "./schema";

export interface InsightsQuery {
  from: Date;
  to: Date;
  /** Only these workspaces; null for every workspace. */
  workspaceIds: readonly string[] | null;
  /** Only runs (and their PRs) of this blueprint. Activity and plans are not narrowed by it. */
  blueprint?: string | null;
  followUpDays: number;
}

const isoDay = (col: SQL | unknown) => sql<string>`to_char((${col} at time zone 'UTC')::date, 'YYYY-MM-DD')`;

export async function loadInsightsData(db: Db, q: InsightsQuery): Promise<InsightsData> {
  const empty: InsightsData = { runs: [], prs: [], candidates: [], activity: [], planVersions: [], planApprovals: [] };
  if (q.workspaceIds && q.workspaceIds.length === 0) return empty;
  const inWs = (col: Parameters<typeof inArray>[0]) => (q.workspaceIds ? inArray(col, [...q.workspaceIds]) : undefined);
  const byBlueprint = q.blueprint ? eq(runs.blueprint, q.blueprint) : undefined;
  const inRange = (col: Parameters<typeof gte>[0]) => and(gte(col, q.from), lt(col, q.to));

  const runFilter = and(inWs(runs.workspaceId), byBlueprint, inRange(runs.createdAt));
  const runIds = db.select({ id: runs.id }).from(runs).where(runFilter);

  const [runRows, costs, rounds, questions, takeoverRows, prRows] = await Promise.all([
    db
      .select({
        id: runs.id,
        createdAt: runs.createdAt,
        createdBy: runs.createdBy,
        workspaceId: runs.workspaceId,
        teamId: workspaces.teamId,
        blueprint: runs.blueprint,
        status: runs.status,
        sandboxMs: runs.sandboxMs,
        sandboxRateUsd: runs.sandboxRateUsd,
      })
      .from(runs)
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .where(runFilter),
    db
      .select({ runId: modelCalls.runId, usd: sql<number>`coalesce(sum(${modelCalls.costUsd}), 0)`.mapWith(Number) })
      .from(modelCalls)
      .where(inArray(modelCalls.runId, runIds))
      .groupBy(modelCalls.runId),
    // The engine logs "CI round N: <state>" once per round it waits on (engine.ts, waitForCi).
    db
      .select({ runId: runEvents.runId, n: sql<number>`count(*)`.mapWith(Number) })
      .from(runEvents)
      .where(and(inArray(runEvents.runId, runIds), sql`${runEvents.event}->>'type' = 'log'`, sql`${runEvents.event}->>'message' like 'CI round %'`))
      .groupBy(runEvents.runId),
    db
      .select({ runId: messages.runId, n: sql<number>`count(*)`.mapWith(Number) })
      .from(messages)
      .where(and(eq(messages.kind, "question"), inArray(messages.runId, runIds)))
      .groupBy(messages.runId),
    db
      .select({ runId: takeovers.runId, n: sql<number>`count(*)`.mapWith(Number) })
      .from(takeovers)
      .where(inArray(takeovers.runId, runIds))
      .groupBy(takeovers.runId),
    db
      .select({
        id: pullRequests.id,
        runId: pullRequests.runId,
        workspaceId: pullRequests.workspaceId,
        teamId: workspaces.teamId,
        blueprint: runs.blueprint,
        repo: pullRequests.repo,
        number: pullRequests.number,
        url: pullRequests.url,
        title: pullRequests.title,
        files: pullRequests.files,
        handedOffAt: runs.createdAt,
        createdAt: pullRequests.createdAt,
        firstReviewedAt: pullRequests.firstReviewedAt,
        mergedAt: pullRequests.mergedAt,
        closedAt: pullRequests.closedAt,
        state: pullRequests.state,
        deployStatus: runs.deployStatus,
      })
      .from(pullRequests)
      .innerJoin(runs, eq(pullRequests.runId, runs.id))
      .innerJoin(workspaces, eq(pullRequests.workspaceId, workspaces.id))
      .where(
        and(
          inWs(pullRequests.workspaceId),
          byBlueprint,
          or(inRange(pullRequests.createdAt), inRange(pullRequests.firstReviewedAt), inRange(pullRequests.mergedAt), inRange(pullRequests.closedAt)),
        ),
      ),
  ]);

  const count = (rows: { runId: string | null; n: number }[]) => new Map(rows.map((r) => [r.runId, r.n]));
  const cost = new Map(costs.map((c) => [c.runId, c.usd]));
  const ci = count(rounds);
  const asked = count(questions);
  const taken = count(takeoverRows);
  const insightRuns: InsightRun[] = runRows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    createdBy: r.createdBy,
    workspaceId: r.workspaceId,
    teamId: r.teamId,
    blueprint: r.blueprint,
    status: r.status,
    costUsd: (cost.get(r.id) ?? 0) + (sandboxCostUsd(r.sandboxMs, r.sandboxRateUsd) ?? 0),
    ciRounds: ci.get(r.id) ?? 0,
    questions: asked.get(r.id) ?? 0,
    takeovers: taken.get(r.id) ?? 0,
  }));
  // `merged_at` comes from GitHub's merge webhook or, since HALL-64, the review sync. A PR merged
  // before either (or whose delivery was missed) has state "merged" and only `closed_at`: count it
  // as merged then, so it isn't dropped from every outcome figure.
  const prs: InsightPr[] = prRows.map((p) => (p.state === "merged" && !p.mergedAt ? { ...p, mergedAt: p.closedAt } : p));

  // Later PRs in the repositories of PRs merged in the period, in any workspace: reverts and fixes.
  const repos = [...new Set(prs.filter((p) => p.mergedAt).map((p) => p.repo.toLowerCase()))];
  const candidates: FollowUpCandidate[] = repos.length
    ? await db
        .select({
          id: pullRequests.id,
          workspaceId: pullRequests.workspaceId,
          repo: pullRequests.repo,
          number: pullRequests.number,
          title: pullRequests.title,
          url: pullRequests.url,
          files: pullRequests.files,
          createdAt: pullRequests.createdAt,
        })
        .from(pullRequests)
        .where(and(inArray(sql`lower(${pullRequests.repo})`, repos), gte(pullRequests.createdAt, q.from), lt(pullRequests.createdAt, new Date(q.to.getTime() + q.followUpDays * DAY_MS))))
    : [];

  // Activity: starting a run, writing in a session, and reviewing a plan, one row per person, workspace and day.
  const runDay = isoDay(runs.createdAt);
  const msgDay = isoDay(messages.createdAt);
  const reviewDay = isoDay(planReviews.updatedAt);
  const [fromRuns, fromMessages, fromReviews, versions, approvals] = await Promise.all([
    db
      .selectDistinct({ userId: runs.createdBy, day: runDay, workspaceId: runs.workspaceId, teamId: workspaces.teamId })
      .from(runs)
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .where(and(inWs(runs.workspaceId), inRange(runs.createdAt), sql`${runs.createdBy} is not null`)),
    db
      .selectDistinct({ userId: messages.authorId, day: msgDay, workspaceId: sessions.workspaceId, teamId: workspaces.teamId })
      .from(messages)
      .innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(inWs(sessions.workspaceId), inRange(messages.createdAt), eq(messages.role, "user"), sql`${messages.authorId} is not null`)),
    db
      .selectDistinct({ userId: planReviews.reviewerId, day: reviewDay, workspaceId: sessions.workspaceId, teamId: workspaces.teamId })
      .from(planReviews)
      .innerJoin(planVersions, eq(planReviews.planVersionId, planVersions.id))
      .innerJoin(plans, eq(planVersions.planId, plans.id))
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(inWs(sessions.workspaceId), inRange(planReviews.updatedAt), ne(planReviews.state, "requested"), sql`${planReviews.reviewerId} is not null`)),
    db
      .select({ planId: planVersions.planId, at: planVersions.createdAt, workspaceId: sessions.workspaceId, teamId: workspaces.teamId })
      .from(planVersions)
      .innerJoin(plans, eq(planVersions.planId, plans.id))
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(inWs(sessions.workspaceId), inRange(planVersions.createdAt))),
    db
      .select({ planId: planVersions.planId, at: planReviews.updatedAt, workspaceId: sessions.workspaceId, teamId: workspaces.teamId })
      .from(planReviews)
      .innerJoin(planVersions, eq(planReviews.planVersionId, planVersions.id))
      .innerJoin(plans, eq(planVersions.planId, plans.id))
      .innerJoin(sessions, eq(plans.sessionId, sessions.id))
      .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
      .where(and(inWs(sessions.workspaceId), inRange(planReviews.updatedAt), eq(planReviews.state, "approved"))),
  ]);
  const activity: InsightActivity[] = [...fromRuns, ...fromMessages, ...fromReviews].flatMap((a) => (a.userId ? [{ ...a, userId: a.userId }] : []));
  const planVersionEvents: InsightPlanEvent[] = versions;
  const planApprovalEvents: InsightPlanEvent[] = approvals;

  return { runs: insightRuns, prs, candidates, activity, planVersions: planVersionEvents, planApprovals: planApprovalEvents };
}

/**
 * Agent pull requests that were waiting at some point between `from` and `to`: opened before `to`, and
 * not merged or closed before `from`. For the review backlog over time (gustwork#214,
 * `reviewBacklogByWorkspace` in @gustwork/core). Not narrowed by blueprint.
 */
export async function loadReviewBacklog(db: Db, q: { from: Date; to: Date; workspaceIds: readonly string[] | null }): Promise<BacklogPr[]> {
  if (q.workspaceIds && q.workspaceIds.length === 0) return [];
  const ended = sql<Date | null>`coalesce(${pullRequests.mergedAt}, ${pullRequests.closedAt})`;
  const rows = await db
    .select({ workspaceId: pullRequests.workspaceId, createdAt: pullRequests.createdAt, mergedAt: pullRequests.mergedAt, closedAt: pullRequests.closedAt, state: pullRequests.state })
    .from(pullRequests)
    .where(
      and(
        q.workspaceIds ? inArray(pullRequests.workspaceId, [...q.workspaceIds]) : undefined,
        lt(pullRequests.createdAt, q.to),
        or(sql`${ended} is null`, gte(ended, q.from)),
      ),
    );
  // A merged or closed one whose time the sync never recorded is treated as ended when it opened: it isn't waiting.
  return rows.map((r) => ({ workspaceId: r.workspaceId, createdAt: r.createdAt, endedAt: r.mergedAt ?? r.closedAt ?? (r.state === "merged" || r.state === "closed" ? r.createdAt : null) }));
}
