import { isBadDeploy, summarizeDeploys, type DeployReport, type DeployStatus } from "@gustwork/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { inWorkspacesOnCodeHost, onCodeHost, type HostScope } from "./code-host";
import { deployments, pullRequests, runs, workspaces } from "./schema";
import type { Exec } from "./threads";

/*
 * Following agent PRs past merge (docs/deploys.md). Deploy reports come from
 * GitHub's webhooks and from POST /api/v1/deployments; both are stored here.
 * Nothing in this file deploys, promotes or rolls back anything.
 *
 * Repositories are compared in lower case: `pull_requests.repo` keeps the
 * workspace's spelling, while webhooks and the API are lower-cased on the way in.
 */

const FINAL: readonly DeployStatus[] = ["success", "failure", "rolled_back"];
const sameRepo = (col: typeof pullRequests.repo | typeof workspaces.repo, repo: string) => sql`lower(${col}) = ${repo.toLowerCase()}`;

/**
 * A pull request was merged. If Gustwork opened it (the review inbox recorded it in
 * `pull_requests`), remember its merge commit and attach any deploy of that commit that
 * arrived first. PRs people opened themselves are ignored; their deploys still count as
 * "human" in the rates. Returns the run whose deploy status may have changed.
 */
export async function recordMerge(db: Exec, m: { repo: string; number: number; mergeSha: string; mergedAt: Date }, host?: HostScope): Promise<{ runId: string | null; attached: number }> {
  const [pr] = await db
    .update(pullRequests)
    .set({ mergeSha: m.mergeSha, mergedAt: m.mergedAt })
    // Only the host the merge happened on (gustwork#212): another host may have the same repository and number.
    .where(and(sameRepo(pullRequests.repo, m.repo), eq(pullRequests.number, m.number), host ? inWorkspacesOnCodeHost(pullRequests.workspaceId, host) : undefined))
    .returning({ id: pullRequests.id, runId: pullRequests.runId });
  if (!pr) return { runId: null, attached: 0 };
  const early = await db
    .update(deployments)
    .set({ pullRequestId: pr.id, runId: pr.runId })
    .where(and(eq(deployments.repo, m.repo.toLowerCase()), eq(deployments.sha, m.mergeSha), isNull(deployments.pullRequestId)))
    .returning({ id: deployments.id });
  return { runId: pr.runId, attached: early.length };
}

export type RecordResult = { recorded: false; reason: string } | { recorded: true; deploymentId: string; runId: string | null; status: DeployStatus };

/**
 * Stores one deploy report and links it to the PR it ships, if Gustwork opened one. Reports
 * for repositories without a workspace are refused, so Gustwork doesn't collect deploys it
 * can't show anyone. Statuses can arrive out of order: a finished deploy never goes back to
 * queued or in progress, but every report that says something new is kept in `history`. A report
 * with the last step's status and no new description adds no step and keeps the deploy's time; it
 * can still fill in links and the pull request.
 */
export async function recordDeployment(db: Exec, organizationId: string, report: DeployReport, source: "github" | "gitlab" | "api", host?: HostScope): Promise<RecordResult> {
  const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(and(sameRepo(workspaces.repo, report.repo), host ? onCodeHost(host) : undefined)).limit(1);
  if (!ws) return { recorded: false, reason: `No workspace in Gustwork uses ${report.repo}.` };

  const [pr] = await db
    .select({ id: pullRequests.id, runId: pullRequests.runId })
    .from(pullRequests)
    .where(and(sameRepo(pullRequests.repo, report.repo), report.pr !== null ? eq(pullRequests.number, report.pr) : eq(pullRequests.mergeSha, report.sha), host ? inWorkspacesOnCodeHost(pullRequests.workspaceId, host) : undefined))
    .limit(1);

  const entry = { status: report.status, at: new Date().toISOString(), description: report.description };
  const excluded = (col: string) => sql.raw(`excluded.${col}`);
  const keepFinal = sql`case when ${deployments.status} in (${sql.join(
    FINAL.map((s) => sql`${s}`),
    sql`, `,
  )}) and ${excluded("status")} in ('queued', 'in_progress') then ${deployments.status} else ${excluded("status")} end`;
  const last = sql`${deployments.history} -> -1`;
  const repeats = sql`(${last} ->> 'status' is not distinct from ${excluded("status")} and (${excluded("description")} is null or ${last} ->> 'description' is not distinct from ${excluded("description")}))`;
  const [row] = await db
    .insert(deployments)
    .values({
      organizationId,
      source,
      externalId: report.externalId ?? "",
      repo: report.repo.toLowerCase(),
      sha: report.sha,
      environment: report.environment,
      status: report.status,
      url: report.url,
      logUrl: report.logUrl,
      description: report.description,
      history: [entry],
      pullRequestId: pr?.id ?? null,
      runId: pr?.runId ?? null,
    })
    .onConflictDoUpdate({
      target: [deployments.organizationId, deployments.source, deployments.repo, deployments.environment, deployments.sha, deployments.externalId],
      set: {
        status: keepFinal,
        url: sql`coalesce(${excluded("url")}, ${deployments.url})`,
        logUrl: sql`coalesce(${excluded("log_url")}, ${deployments.logUrl})`,
        description: sql`coalesce(${excluded("description")}, ${deployments.description})`,
        history: sql`case when ${repeats} then ${deployments.history} else ${deployments.history} || ${excluded("history")} end`,
        pullRequestId: sql`coalesce(${deployments.pullRequestId}, ${excluded("pull_request_id")})`,
        runId: sql`coalesce(${deployments.runId}, ${excluded("run_id")})`,
        updatedAt: sql`case when ${repeats} then ${deployments.updatedAt} else now() end`,
      },
    })
    .returning();
  return { recorded: true, deploymentId: row!.id, runId: row!.runId, status: row!.status };
}

/** What `refreshRunDeploys` found: set `turnedBad` when the run just became failed or rolled back. */
export interface RunDeployChange {
  status: DeployStatus | null;
  /** The run's session, if it has one: its page shows the deploy pill and the plan's badge. */
  sessionId: string | null;
  turnedBad: null | {
    run: { id: string; workspaceId: string; sessionId: string | null; createdBy: string | null; blueprint: string };
    /** The newest deploy with that status: where it happened and where to look. */
    deploy: { environment: string; url: string | null; logUrl: string | null } | null;
  };
}

/** Recomputes `runs.deploy_status` from the run's deploys. */
export async function refreshRunDeploys(db: Exec, runId: string): Promise<RunDeployChange> {
  const rows = await db
    .select({ environment: deployments.environment, status: deployments.status, updatedAt: deployments.updatedAt, url: deployments.url, logUrl: deployments.logUrl })
    .from(deployments)
    .where(eq(deployments.runId, runId));
  const next = summarizeDeploys(rows);
  const [before] = await db.select({ deployStatus: runs.deployStatus }).from(runs).where(eq(runs.id, runId));
  const [run] = await db
    .update(runs)
    .set({ deployStatus: next })
    .where(eq(runs.id, runId))
    .returning({ id: runs.id, workspaceId: runs.workspaceId, sessionId: runs.sessionId, createdBy: runs.createdBy, blueprint: runs.blueprint });
  const sessionId = run?.sessionId ?? null;
  if (!run || !next || !isBadDeploy(next) || before?.deployStatus === next) return { status: next, sessionId, turnedBad: null };
  const bad = rows.filter((r) => r.status === next).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
  return { status: next, sessionId, turnedBad: { run, deploy: bad ? { environment: bad.environment, url: bad.url, logUrl: bad.logUrl } : null } };
}
