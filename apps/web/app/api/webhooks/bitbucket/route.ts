import { withOrganization } from "@gustwork/db";
import { bitbucketForge } from "@gustwork/forge-bitbucket";
import { expandCommit, mayFix, parseCodeIndexEvent, parseFixTrigger, parseMergedPullRequest, parsePullRequestEvent, verifySignature, type BitbucketKind } from "@gustwork/forge-bitbucket/webhook";
import { queueAutoReview } from "@/lib/auto-review";
import { bitbucketForWebhook, bitbucketWebhook, webhookHostScope } from "@/lib/code-host";
import { recordMerge } from "@/lib/deploys";
import { fixFromComment } from "@/lib/feedback";
import { enqueueCodeIndex } from "@/lib/queue";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/** Bitbucket doesn't document a limit; GitLab's 25 MB is generous for any push or pull request. */
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * Bitbucket Cloud and Data Center repository webhooks (docs/code-hosts.md). Pull request
 * events start automatic reviews (lib/auto-review.ts), pushes keep the code search index
 * current, and merges follow pull requests Gustwork opened to their deploys. Neither edition has
 * issues: Atlassian removed Bitbucket Cloud's in August 2026 (gustwork#394).
 *
 * Nobody is signed in here. Both editions sign the body with the webhook's secret
 * (`X-Hub-Signature`), which is checked before anything is parsed. Self-hosted only.
 */
export async function POST(request: Request) {
  const hook = await bitbucketWebhook();
  if (!hook) return Response.json({ error: "webhooks are not set up: connect Bitbucket under Admin → Setup, or set BITBUCKET_WEBHOOK_SECRET" }, { status: 503 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  if (!verifySignature(hook.secret, body, request.headers.get("x-hub-signature"))) return Response.json({ error: "invalid signature" }, { status: 401 });

  const name = request.headers.get("x-event-key") ?? "";
  // Data Center's "Test connection" button.
  if (name === "diagnostics:ping") return Response.json({ ok: true });
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const organizationId = hook.organizationId;
  // A retry repeats the body; the request ids the editions send are not documented to survive one (HALL-95).
  return onceDelivered("bitbucket", deliveryKey(null, name, body), () => (organizationId ? withOrganization(organizationId, () => handle(name, payload)) : handle(name, payload)));
}

/** The editions' event names don't overlap: Data Center's are `pr:…` and `repo:refs_changed`. */
const kindOf = (name: string): BitbucketKind => (name.startsWith("pr:") || name === "repo:refs_changed" || name === "repo:modified" ? "bitbucket-dc" : "bitbucket");

async function handle(name: string, payload: unknown): Promise<Response> {
  const conn = await bitbucketForWebhook();
  const kind = conn?.kind ?? kindOf(name);
  // Cloud payloads name commits by 12-character hashes; runs and reviews need full ones.
  const full = (repo: string, sha: string) => (conn ? expandCommit(conn.client, repo, sha) : Promise.resolve(sha));
  // Only workspaces on Bitbucket: with several code hosts (gustwork#212), the same path elsewhere is another repository.
  const scope = await webhookHostScope(kind);

  // `/gustwork fix` on a pull request an agent opened: the agent addresses its review feedback (lib/feedback.ts).
  const fix = parseFixTrigger(kind, name, payload);
  if (!("ignored" in fix)) {
    const result = await fixFromComment(fix.trigger, "Bitbucket", async () => (conn ? mayFix(conn.client, fix.trigger.repo, fix.check.user) : false), scope, async () => (conn ? bitbucketForge(conn.client) : null));
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  const codeJob = parseCodeIndexEvent(kind, name, payload);
  if (codeJob) {
    await enqueueCodeIndex(codeJob);
    return Response.json({ ok: true, codeIndex: "discover" in codeJob ? "discover" : codeJob.repo }, { status: 202 });
  }
  const merged = parseMergedPullRequest(kind, name, payload);
  if (merged) {
    const { runId } = await recordMerge({ ...merged, mergeSha: await full(merged.repo, merged.mergeSha) }, scope);
    return Response.json({ ok: true, merged: `${merged.repo}#${merged.number}`, matchedRun: runId });
  }
  const event = parsePullRequestEvent(kind, name, payload);
  if (!event) return Response.json({ ok: true, skipped: "nothing to do for this event" });
  const result = await queueAutoReview({ ...event, headSha: await full(event.repo, event.headSha) }, kind, scope);
  return Response.json({ ok: true, ...result }, { status: "queued" in result ? 202 : 200 });
}
