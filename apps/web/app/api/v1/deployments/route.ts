import { assertAllowed, check, parseDeployReport } from "@gustwork/core";
import { workspaces } from "@gustwork/db";
import { and, sql } from "drizzle-orm";
import { api, ApiError, body, json } from "@/lib/api";
import { db } from "@/lib/db";
import { recordDeployment } from "@/lib/deploys";
import { inServiceWorkspaces, type ServiceCaller } from "@/lib/service-accounts";

/**
 * POST /api/v1/deployments: a deploy system tells Gustwork where a commit was deployed
 * (docs/deploys.md). Authenticated with a service account token holding `deployments:write`
 * (docs/integrations.md, "Service accounts"), limited to its workspaces' repositories; or with a
 * person's API token from `gustwork login`, whose person needs Manage workspaces, because a
 * report can mark a run "Rolled back" and notify whoever started it.
 *
 *   { "repo": "acme/shop", "sha": "<40 hex>", "environment": "production",
 *     "status": "queued|in_progress|success|failure|rolled_back",
 *     "url": "https://…", "logUrl": "https://…", "description": "…", "id": "deploy-123", "pr": 42 }
 *
 * Gustwork only records this. It never triggers, promotes or rolls back a deploy.
 */
export const POST = api(
  async (actor, req) => {
    assertAllowed(check(actor, "manage_workspaces"));
    return record(await body(req), actor.organizationId);
  },
  {
    scope: "deployments:write",
    handler: async (caller, req) => record(await body(req), caller.organizationId, caller),
  },
);

async function record(input: unknown, organizationId: string, caller?: ServiceCaller) {
  const parsed = parseDeployReport(input);
  if (!parsed.ok) throw new ApiError(400, parsed.error, "invalid");
  if (caller && !(await reachesRepo(caller, parsed.report.repo))) {
    throw new ApiError(403, `This token is limited to workspaces that don't use ${parsed.report.repo}.`, "forbidden");
  }
  const result = await recordDeployment(parsed.report, "api", organizationId);
  if (!result.recorded) throw new ApiError(422, result.reason, "unknown_repo");
  return json({ id: result.deploymentId, status: result.status, matchedRun: result.runId });
}

/** A token limited to workspaces reports only for their repositories. */
async function reachesRepo(caller: ServiceCaller, repo: string): Promise<boolean> {
  if (caller.workspaceIds === null) return true;
  const rows = await db.select({ id: workspaces.id }).from(workspaces).where(and(inServiceWorkspaces(workspaces.id, caller), sql`lower(${workspaces.repo}) = ${repo}`)).limit(1);
  return rows.length > 0;
}
