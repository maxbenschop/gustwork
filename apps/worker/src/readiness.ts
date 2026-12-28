import { agentRunRecord, assessReadiness, CI_CONFIG_FILE, configFileIn, OUTCOME_BLUEPRINTS, OUTCOME_WINDOW_DAYS, type ForgeInsights, type ReadinessReport } from "@gustwork/core";
import { readinessReports, runEvents, runs, workspaces, type Db } from "@gustwork/db";
import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";

/** Base-branch commits whose checks the report reads: one GitHub request each. */
const HISTORY_COMMITS = 30;

type Workspace = typeof workspaces.$inferSelect;

/**
 * Collects one workspace's signals (repo tree and check history from GitHub,
 * agent runs from Gustwork's own tables), scores them and stores the report.
 * A GitHub call that fails leaves its gates "unknown" instead of failing the job.
 */
export async function refreshReadiness(db: Db, insights: ForgeInsights, ws: Workspace): Promise<ReadinessReport> {
  const soft = <T>(what: string, p: Promise<T>) =>
    p.catch((err) => {
      console.warn(`[readiness] ${ws.repo}: couldn't read ${what}: ${err instanceof Error ? err.message : err}`);
      return null;
    });
  const [files, commits, agentRuns] = await Promise.all([
    soft("files", insights.listFiles({ repo: ws.repo, ref: ws.baseBranch })),
    soft("check history", insights.checkHistory({ repo: ws.repo, branch: ws.baseBranch, limit: HISTORY_COMMITS })),
    loadAgentRuns(db, ws.id),
  ]);
  const configFile = files ? configFileIn(files) : undefined;
  const [ciConfig, checksConfig] = await Promise.all([
    files ? readCiConfig(insights, ws, files.filter(CI_CONFIG_FILE).slice(0, 20)) : null,
    configFile ? soft(configFile, insights.readFile({ repo: ws.repo, ref: ws.baseBranch, path: configFile })) : null,
  ]);
  const report = assessReadiness({ files, ciConfig, checksConfig, commits, runs: agentRuns, now: new Date().toISOString() });
  await db.insert(readinessReports).values({ workspaceId: ws.id, report: report as unknown as Record<string, unknown> });
  return report;
}

/** The CI config files joined; a file that can't be read is skipped. */
async function readCiConfig(insights: ForgeInsights, ws: Workspace, paths: string[]): Promise<string | null> {
  const texts = await Promise.all(paths.map((path) => insights.readFile({ repo: ws.repo, ref: ws.baseBranch, path }).catch(() => "")));
  const joined = texts.filter(Boolean).join("\n");
  return joined || null;
}

async function loadAgentRuns(db: Db, workspaceId: string) {
  const since = new Date(Date.now() - OUTCOME_WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({ id: runs.id, status: runs.status, createdAt: runs.createdAt })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), inArray(runs.blueprint, OUTCOME_BLUEPRINTS), gte(runs.createdAt, since)));
  if (rows.length === 0) return [];
  const events = await db
    .select({ runId: runEvents.runId, event: runEvents.event, createdAt: runEvents.createdAt })
    .from(runEvents)
    .where(
      and(
        inArray(
          runEvents.runId,
          rows.map((r) => r.id),
        ),
        sql`${runEvents.event}->>'type' in ('log', 'step.started', 'step.finished', 'tests.finished')`,
      ),
    )
    .orderBy(asc(runEvents.id));
  const byRun = new Map<string, { event: Record<string, unknown>; createdAt: string }[]>();
  for (const e of events) byRun.set(e.runId, [...(byRun.get(e.runId) ?? []), { event: e.event, createdAt: e.createdAt.toISOString() }]);
  return rows.map((r) => agentRunRecord({ status: r.status, createdAt: r.createdAt.toISOString() }, byRun.get(r.id) ?? []));
}

/** `{ workspaceId }` refreshes one workspace; no id (the daily schedule) refreshes every workspace, one at a time. */
export async function handleReadinessJob(db: Db, insightsFor: (ws: typeof workspaces.$inferSelect) => ForgeInsights, data: { workspaceId?: string } | undefined) {
  const targets = data?.workspaceId
    ? await db.select().from(workspaces).where(eq(workspaces.id, data.workspaceId))
    : await db.select().from(workspaces).orderBy(asc(workspaces.createdAt));
  for (const ws of targets) {
    try {
      const r = await refreshReadiness(db, insightsFor(ws), ws);
      console.log(`[readiness] ${ws.repo}: ${r.level}`);
    } catch (err) {
      console.error(`[readiness] ${ws.repo}:`, err);
    }
  }
}
