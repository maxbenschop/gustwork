import "server-only";
import type { DeployReport } from "@gustwork/core";
import { recordDeployment as storeDeployment, recordMerge as storeMerge, type HostScope, type RecordResult } from "@gustwork/db";
import type { MergedPullRequest } from "@gustwork/forge-github/webhook";
import { tellRunDeploys } from "@gustwork/notify/deploys";
import { organization } from "./auth";
import { db } from "./db";
import { closeTicketAfterMerge } from "./ticket-status";

/*
 * Following agent PRs past merge (docs/deploys.md). The SQL lives in
 * @gustwork/db (src/deploys.ts, tested on PGlite); telling people is in
 * @gustwork/notify (src/deploys.ts), shared with the worker's pull request sync.
 * Nothing here deploys, promotes or rolls back anything.
 */

/** A merged pull request from GitHub's webhook: remember its merge commit if Gustwork opened it. */
/** `scope`: the workspaces on the code host the merge happened on (`webhookHostScope`, gustwork#212). */
export async function recordMerge(m: MergedPullRequest, scope?: HostScope): Promise<{ runId: string | null }> {
  const { runId, attached } = await storeMerge(db, m, scope);
  if (runId && attached) {
    await tellRunDeploys(db, runId);
    await closeTicketAfterMerge(runId);
  }
  return { runId };
}

/** One deploy report, from GitHub or the API. */
export async function recordDeployment(report: DeployReport, source: "github" | "gitlab" | "api", organizationId?: string, scope?: HostScope): Promise<RecordResult> {
  const result = await storeDeployment(db, organizationId ?? (await organization()).id, report, source, scope);
  if (result.recorded && result.runId) await tellRunDeploys(db, result.runId);
  return result;
}
