import "server-only";
import { comments, deployments, messages, planVersions, plans, runEvents, runs, sessions, workspaces } from "@gustwork/db";
import { codeHostTerms, STACK_LOG_SQL_PATTERN, stackLogTotal } from "@gustwork/core";
import { and, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { inVisibleRuns, inVisibleWorkspaces } from "./access";
import { hostTerms, workspaceHosts } from "./code-host";
import { db } from "./db";
import { buildMyWork, type BadDeploy, type MyWork, type PlanFeedback, type PrEvent } from "./my-work";
import { safeTimeZone, startOfDay } from "./time";

/** Set by components/home/TimeZoneCookie so "Done today" follows the viewer's clock. */
export const TZ_COOKIE = "gustwork_tz";

/** Look back a little over a week: older failures stop waiting on you (lib/my-work.ts). */
const WINDOW_MS = 8 * 86_400_000;
const ACTIVE = ["queued", "running", "taken_over"] as const;
/** A failed or rolled-back deploy keeps waiting on you for a month unless someone investigates it. */
const DEPLOY_WINDOW_MS = 30 * 86_400_000;

export async function viewerDayStart(now: Date): Promise<Date> {
  const tz = (await cookies()).get(TZ_COOKIE)?.value;
  return startOfDay(now, safeTimeZone(tz ? decodeURIComponent(tz) : null));
}

/** Loads the rows "My work" is built from: only recent or active work, never the whole history. */
export async function loadMyWork(userId: string, now = new Date()): Promise<MyWork> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const recentOrActive = or(gte(runs.createdAt, since), inArray(runs.status, [...ACTIVE]));
  // Only workspaces the viewer can still see (lib/access.ts).
  const [sessionScope, runScope, questionScope] = await Promise.all([inVisibleWorkspaces(sessions.workspaceId), inVisibleWorkspaces(runs.workspaceId), inVisibleRuns()]);

  const sessionRows = await db
    .select({
      id: sessions.id,
      workspaceId: sessions.workspaceId,
      workspaceName: workspaces.name,
      title: sessions.title,
      createdBy: sessions.createdBy,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .where(
      and(
        sessionScope,
        or(
          and(eq(sessions.createdBy, userId), gte(sessions.createdAt, since)),
          sql`exists (select 1 from ${runs} where ${runs.sessionId} = ${sessions.id}
            and (${runs.createdBy} = ${userId} or ${sessions.createdBy} = ${userId})
            and (${runs.createdAt} >= ${since} or ${runs.status} in ('queued', 'running')))`,
          sql`${sessions.createdBy} = ${userId} and exists (select 1 from ${comments}
            join ${planVersions} on ${planVersions.id} = ${comments.planVersionId}
            join ${plans} on ${plans.id} = ${planVersions.planId}
            where ${plans.sessionId} = ${sessions.id} and ${comments.resolved} = false and ${comments.createdAt} >= ${since})`,
        ),
      ),
    );
  const sessionIds = sessionRows.map((s) => s.id);

  const runColumns = {
    id: runs.id,
    workspaceId: runs.workspaceId,
    workspaceName: workspaces.name,
    sessionId: runs.sessionId,
    blueprint: runs.blueprint,
    status: runs.status,
    createdBy: runs.createdBy,
    createdAt: runs.createdAt,
    startedAt: runs.startedAt,
    finishedAt: runs.finishedAt,
    branch: runs.branch,
    prUrl: runs.prUrl,
    error: runs.error,
    heldForReviewAt: runs.heldForReviewAt,
  };
  const [sessionRuns, looseRuns, questionRows, planRows] = await Promise.all([
    sessionIds.length
      ? db.select(runColumns).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(and(inArray(runs.sessionId, sessionIds), recentOrActive, runScope))
      : [],
    // Runs outside a session (PR reviews): everyone's, so a teammate's rerun on the same branch counts as continuing yours.
    db.select(runColumns).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(and(isNull(runs.sessionId), recentOrActive, runScope)),
    sessionIds.length
      ? db
          .select({ id: messages.id, sessionId: messages.sessionId, runId: messages.runId, content: messages.content, createdAt: messages.createdAt })
          .from(messages)
          .where(and(inArray(messages.sessionId, sessionIds), eq(messages.kind, "question"), gte(messages.createdAt, since), questionScope, sql`${messages.meta}->>'answeredBy' is null and ${messages.meta}->>'answeredById' is null`))
      : [],
    sessionIds.length
      ? db
          .select({ planId: plans.id, sessionId: plans.sessionId, title: plans.title, versionId: planVersions.id, version: planVersions.version })
          .from(plans)
          .innerJoin(planVersions, eq(planVersions.planId, plans.id))
          .where(and(inArray(plans.sessionId, sessionIds), ne(plans.status, "handed_off")))
      : [],
  ]);

  // Open comments by teammates on the latest version of each plan still being written.
  const latestVersion = new Map<string, (typeof planRows)[number]>();
  for (const p of planRows) if ((latestVersion.get(p.planId)?.version ?? 0) < p.version) latestVersion.set(p.planId, p);
  const versionIds = [...latestVersion.values()].map((p) => p.versionId);
  const openComments = versionIds.length
    ? await db
        .select({ planVersionId: comments.planVersionId, createdAt: comments.createdAt })
        .from(comments)
        .where(and(inArray(comments.planVersionId, versionIds), eq(comments.resolved, false), or(isNull(comments.authorId), ne(comments.authorId, userId))))
    : [];
  const feedback: PlanFeedback[] = [...latestVersion.values()].flatMap((p) => {
    const mine = openComments.filter((c) => c.planVersionId === p.versionId);
    if (!mine.length) return [];
    return [{ planId: p.planId, sessionId: p.sessionId, title: p.title, version: p.version, openComments: mine.length, oldestAt: new Date(Math.min(...mine.map((c) => c.createdAt.getTime()))) }];
  });

  const allRuns = [...sessionRuns, ...looseRuns];
  const implementIds = allRuns.filter((r) => r.blueprint.startsWith("implement")).map((r) => r.id);
  const eventRows = implementIds.length
    ? await db
        .select({ runId: runEvents.runId, event: runEvents.event, createdAt: runEvents.createdAt })
        .from(runEvents)
        .where(
          and(
            inArray(runEvents.runId, implementIds),
            or(sql`${runEvents.event}->>'type' = 'pr.opened'`, sql`(${runEvents.event}->>'type' = 'log' and ${runEvents.event}->>'message' ~ ${STACK_LOG_SQL_PATTERN})`),
          ),
        )
    : [];
  const prEvents: PrEvent[] = eventRows.map((e) => {
    if (e.event.type === "pr.opened") return { runId: e.runId, kind: "opened", reused: e.event.reused === true, at: e.createdAt };
    return { runId: e.runId, kind: "stack", total: stackLogTotal(e.event.message), at: e.createdAt };
  });

  // Merged changes of yours that failed to deploy or were rolled back, until someone investigates (docs/deploys.md).
  const deployRows = await db
    .select({
      runId: runs.id,
      workspaceId: runs.workspaceId,
      workspaceName: workspaces.name,
      sessionId: runs.sessionId,
      sessionTitle: sessions.title,
      blueprint: runs.blueprint,
      status: deployments.status,
      environment: deployments.environment,
      at: deployments.updatedAt,
    })
    .from(deployments)
    .innerJoin(runs, eq(deployments.runId, runs.id))
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(sessions, eq(runs.sessionId, sessions.id))
    .where(
      and(
        runScope,
        inArray(runs.deployStatus, ["failure", "rolled_back"]),
        inArray(deployments.status, ["failure", "rolled_back"]),
        isNull(deployments.investigatedAt),
        gte(deployments.updatedAt, new Date(now.getTime() - DEPLOY_WINDOW_MS)),
        or(eq(runs.createdBy, userId), eq(sessions.createdBy, userId)),
      ),
    );
  const newestBad = new Map<string, BadDeploy>();
  for (const d of deployRows) {
    if ((newestBad.get(d.runId)?.at ?? 0) > d.at) continue;
    newestBad.set(d.runId, {
      ...d,
      status: d.status as BadDeploy["status"],
      sessionHref: d.sessionId ? `/w/${d.workspaceId}/s/${d.sessionId}` : null,
    });
  }

  return buildMyWork({
    terms: await hostTerms(),
    // Several code hosts (gustwork#212): each run in its own workspace's host's words.
    termsFor: await (async () => {
      const hostOf = await workspaceHosts();
      return (workspaceId: string) => codeHostTerms(hostOf(workspaceId));
    })(),
    deploys: [...newestBad.values()],
    userId,
    now,
    dayStart: await viewerDayStart(now),
    sessions: sessionRows,
    runs: allRuns,
    questions: questionRows,
    plans: feedback,
    prEvents,
  });
}
