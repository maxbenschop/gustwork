import { withOrganization } from "@gustwork/db";
import { GitLabForge } from "@gustwork/forge-gitlab";
import { mayStartWork, parseCodeIndexEvent, parseDeployment, parseFixTrigger, parseIssueTrigger, parseMergedMergeRequest, parseMergeRequestEvent, verifyWebhookToken } from "@gustwork/forge-gitlab/webhook";
import { queueAutoReview } from "@/lib/auto-review";
import { gitlabForWebhook, gitlabWebhook, webhookHostScope } from "@/lib/code-host";
import { recordDeployment, recordMerge } from "@/lib/deploys";
import { fixFromComment } from "@/lib/feedback";
import { startFromIssue } from "@/lib/issues";
import { enqueueCodeIndex } from "@/lib/queue";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/** GitLab's own default limit for a webhook payload is 25 MB. */
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * GitLab project webhooks (docs/code-hosts.md). They do what GitHub's do: merge request
 * events start automatic reviews (lib/auto-review.ts), issue and comment events start work
 * from issues (lib/issues.ts), pushes to a default branch keep the code search index
 * current, and merges and deployments follow merge requests Gustwork opened to their deploys.
 *
 * Nobody is signed in here. GitLab does not sign deliveries: it sends the webhook's secret
 * token in `X-Gitlab-Token`, which is checked before the body is read. Self-hosted only.
 *
 * A delivery handled before is acknowledged and does nothing (HALL-95): GitLab 17.4 and later send
 * an `Idempotency-Key` that stays the same across retries; older ones are told apart by their body.
 */
export async function POST(request: Request) {
  const hook = await gitlabWebhook();
  if (!hook) return Response.json({ error: "webhooks are not set up: connect GitLab under Admin → Setup, or set GITLAB_WEBHOOK_SECRET" }, { status: 503 });
  if (!verifyWebhookToken(hook.secret, request.headers.get("x-gitlab-token"))) return Response.json({ error: "invalid token" }, { status: 401 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const name = request.headers.get("x-gitlab-event") ?? "";
  const organizationId = hook.organizationId;
  return onceDelivered("gitlab", deliveryKey(request.headers.get("idempotency-key"), name, body), () => (organizationId ? withOrganization(organizationId, () => handle(name, payload)) : handle(name, payload)));
}

async function handle(name: string, payload: unknown): Promise<Response> {
  // Only workspaces on GitLab: with several code hosts (gustwork#212), the same path elsewhere is another repository.
  const scope = await webhookHostScope("gitlab");
  // `/gustwork fix` on a merge request an agent opened: the agent addresses its review feedback (lib/feedback.ts).
  const fix = parseFixTrigger(name, payload);
  if (!("ignored" in fix)) {
    const result = await fixFromComment(fix.trigger, "GitLab", async () => {
      const conn = await gitlabForWebhook();
      return conn ? mayStartWork(conn.client, fix.trigger.repo, fix.check.user, "developer") : false;
    }, scope, async () => {
      const conn = await gitlabForWebhook();
      return conn ? new GitLabForge(conn.client) : null;
    });
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  if (name === "Issue Hook" || name === "Note Hook") {
    const parsed = parseIssueTrigger(name, payload);
    // GitLab shows the response in the webhook's recent events: say why nothing happened.
    if ("ignored" in parsed) return Response.json({ ok: true, skipped: parsed.ignored });
    // A comment, or an issue opened with the label, proves nothing about its author's role: ask GitLab.
    if (parsed.check) {
      const { user, role } = parsed.check;
      const conn = await gitlabForWebhook();
      if (!conn || !(await mayStartWork(conn.client, parsed.trigger.issue.tracker === "gitlab" ? parsed.trigger.issue.repo : "", user, role))) {
        const skipped =
          role === "developer"
            ? "only the project's Developers, Maintainers and Owners can start work with a comment"
            : "only the project's Planners, Reporters, Developers, Maintainers and Owners can start work by opening an issue with the label";
        return Response.json({ ok: true, skipped });
      }
    }
    const result = await startFromIssue(parsed.trigger, scope);
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  const codeJob = parseCodeIndexEvent(name, payload);
  if (codeJob) {
    await enqueueCodeIndex(codeJob);
    return Response.json({ ok: true, codeIndex: "discover" in codeJob ? "discover" : codeJob.repo }, { status: 202 });
  }
  const deploy = parseDeployment(name, payload);
  if (deploy) {
    const result = await recordDeployment(deploy, "gitlab", undefined, scope);
    return Response.json(result.recorded ? { ok: true, deployment: result.deploymentId, matchedRun: result.runId } : { ok: true, skipped: result.reason });
  }
  const merged = parseMergedMergeRequest(name, payload);
  if (merged) {
    const { runId } = await recordMerge(merged, scope);
    return Response.json({ ok: true, merged: `${merged.repo}!${merged.number}`, matchedRun: runId });
  }
  const event = parseMergeRequestEvent(name, payload);
  if (!event) return Response.json({ ok: true, skipped: "nothing to do for this event" });
  const result = await queueAutoReview(event, "gitlab", scope);
  return Response.json({ ok: true, ...result }, { status: "queued" in result ? 202 : 200 });
}
