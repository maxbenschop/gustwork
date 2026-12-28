import { withOrganization } from "@gustwork/db";
import { AzureDevOpsForge } from "@gustwork/forge-azure-devops";
import { eventType, mayFix, mayStartWork, parseCodeIndexEvent, parseCompletedPullRequest, parseFixTrigger, parseIssueTrigger, parsePullRequestEvent, verifyWebhookAuth } from "@gustwork/forge-azure-devops/webhook";
import { queueAutoReview } from "@/lib/auto-review";
import { azureDevOpsForWebhook, azureDevOpsWebhook, webhookHostScope } from "@/lib/code-host";
import { recordMerge } from "@/lib/deploys";
import { fixFromComment } from "@/lib/feedback";
import { startFromIssue, workspaceRepoInProject } from "@/lib/issues";
import { enqueueCodeIndex } from "@/lib/queue";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/** Service hook payloads carry the whole resource; a pull request with a long description stays far below this. */
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * Azure DevOps service hooks (docs/code-hosts.md). They do what GitHub's webhooks do: pull
 * request events start automatic reviews (lib/auto-review.ts), work items tagged `gustwork` or
 * a `/gustwork` comment start work (lib/issues.ts), pushes to a default branch keep the code
 * search index current, and completed pull requests follow Gustwork's runs to their merge.
 *
 * Nobody is signed in here. Azure DevOps doesn't sign deliveries: Gustwork's subscriptions send
 * basic authentication with a secret password, checked before the body is read. Self-hosted only.
 */
export async function POST(request: Request) {
  const hook = await azureDevOpsWebhook();
  if (!hook) return Response.json({ error: "service hooks are not set up: connect Azure DevOps under Admin → Setup, or set AZURE_DEVOPS_WEBHOOK_SECRET" }, { status: 503 });
  if (!verifyWebhookAuth(hook.secret, request.headers.get("authorization"))) return Response.json({ error: "invalid credentials" }, { status: 401 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const organizationId = hook.organizationId;
  // The body carries the event's own id and a retry repeats it (HALL-95).
  return onceDelivered("azure-devops", deliveryKey(null, "", body), () => (organizationId ? withOrganization(organizationId, () => handle(payload)) : handle(payload)));
}

async function handle(payload: unknown): Promise<Response> {
  const type = eventType(payload);
  // Only workspaces on Azure DevOps: with several code hosts (gustwork#212), the same path elsewhere is another repository.
  const scope = await webhookHostScope("azure-devops");
  // `/gustwork fix` on a pull request an agent opened: the agent addresses its review feedback (lib/feedback.ts).
  const fix = parseFixTrigger(payload);
  if (!("ignored" in fix)) {
    const result = await fixFromComment(fix.trigger, "Azure DevOps", async () => {
      const conn = await azureDevOpsForWebhook();
      return conn ? mayFix(conn.client, fix.trigger.repo, fix.check) : false;
    }, scope, async () => {
      const conn = await azureDevOpsForWebhook();
      return conn ? new AzureDevOpsForge(conn.client) : null;
    });
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  if (type.startsWith("workitem.")) {
    const parsed = parseIssueTrigger(payload);
    // Azure DevOps shows the response in the subscription's history: say why nothing happened.
    if ("ignored" in parsed) return Response.json({ ok: true, skipped: parsed.ignored });
    // A tag or a comment proves nothing about who added it: ask Azure DevOps.
    const conn = await azureDevOpsForWebhook();
    if (!conn || !(await mayStartWork(conn.client, parsed.project, parsed.check))) {
      return Response.json({ ok: true, skipped: "only the project's Contributors and Project Administrators can start work from a work item" });
    }
    // A work item belongs to a project, not a repository: it starts work in the project's workspace.
    const repo = await workspaceRepoInProject(parsed.project, scope);
    if ("ignored" in repo) return Response.json({ ok: true, skipped: repo.ignored });
    const trigger = { ...parsed.trigger, issue: { ...parsed.trigger.issue, repo: repo.repo } };
    const result = await startFromIssue(trigger, scope);
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  const codeJob = parseCodeIndexEvent(payload);
  if (codeJob) {
    await enqueueCodeIndex(codeJob);
    return Response.json({ ok: true, codeIndex: "discover" in codeJob ? "discover" : codeJob.repo }, { status: 202 });
  }
  const completed = parseCompletedPullRequest(payload);
  if (completed) {
    const { runId } = await recordMerge(completed, scope);
    return Response.json({ ok: true, merged: `${completed.repo}!${completed.number}`, matchedRun: runId });
  }
  const event = parsePullRequestEvent(payload);
  if (!event) return Response.json({ ok: true, skipped: "nothing to do for this event" });
  const result = await queueAutoReview(event, "azure-devops", scope);
  return Response.json({ ok: true, ...result }, { status: "queued" in result ? 202 : 200 });
}
