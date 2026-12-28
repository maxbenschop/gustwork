import { DEPLOY_STATUS_LABEL, type DeployStatus } from "@gustwork/core";
import { messages, notifySession, refreshRunDeploys, sessions, type Db, type RunDeployChange } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notify } from "./inbox";

/**
 * Recomputes the run's deploy status and tells the run's open session page, whose deploy pill
 * and "Live in production" badge can change with any report. When it turns into a failure or a rollback, the run's
 * session gets a note and whoever started the run is notified (Needs you); the run also shows
 * under "Needs your attention" on Home until someone investigates it.
 *
 * Shared by the web app (webhooks and the API) and the worker's pull request sync. Safe to repeat:
 * people are told once per change of status.
 */
export async function tellRunDeploys(db: Db, runId: string): Promise<void> {
  const { status, sessionId, turnedBad } = await refreshRunDeploys(db, runId);
  if (status && turnedBad) await reportBadDeploy(db, runId, status, turnedBad);
  if (sessionId) await notifySession(db, sessionId);
}

async function reportBadDeploy(db: Db, runId: string, status: DeployStatus, turnedBad: NonNullable<RunDeployChange["turnedBad"]>): Promise<void> {
  const { run, deploy } = turnedBad;
  const link = deploy?.url ?? deploy?.logUrl;
  const where = deploy ? ` in ${deploy.environment}` : "";
  const what = status === "rolled_back" ? "was rolled back" : "failed to deploy";
  if (run.sessionId) {
    await db.insert(messages).values({
      sessionId: run.sessionId,
      role: "assistant",
      content: `${DEPLOY_STATUS_LABEL[status]}${where}: a change from this session ${what}.${link ? ` [Open the deploy](<${link}>)` : ""} Open the run to investigate it with an agent.`,
      runId,
    });
  }
  if (!run.createdBy) return;
  const [s] = run.sessionId ? await db.select({ title: sessions.title }).from(sessions).where(eq(sessions.id, run.sessionId)) : [];
  try {
    await notify(db, {
      event: "deploy_failed",
      to: [run.createdBy],
      workspaceId: run.workspaceId,
      sessionId: run.sessionId,
      runId,
      title: s?.title ?? `Run ${run.blueprint}`,
      latest: `${DEPLOY_STATUS_LABEL[status]}${where}`,
      body: `A change from this run ${what}. Open the run to investigate it with an agent.`,
      href: `/runs/${runId}`,
    });
  } catch (err) {
    console.error("[notifications] could not record", err);
  }
}
