import { githubEventKey } from "@gustwork/forge-github";
import { verifyWebhookSignature } from "@gustwork/forge-github/webhook";
import { githubWebhookSecret } from "@/lib/github";
import { handleGitHubEvent } from "@/lib/github-events";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/** GitHub caps webhook payloads at 25 MB. */
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * GitHub App webhooks; a GitHub App has one webhook URL, and this is it.
 * `pull_request` events start automatic reviews (lib/auto-review.ts); `issues`
 * and `issue_comment` events start work from issues (lib/issues.ts,
 * docs/issue-trackers.md); pushes to a default branch and changes to the App's
 * installations keep the code search index current (docs/code-search.md); a
 * merged `pull_request` and `deployment_status` follow PRs Gustwork opened to
 * their deploys (lib/deploys.ts, docs/deploys.md). Nobody is signed in here: the delivery is trusted only
 * because its signature matches GITHUB_WEBHOOK_SECRET (or the secret GitHub issued with the App
 * created under Admin → Setup), checked against the raw
 * body before anything is parsed.
 *
 * Hosted (HALL-50): one public App sends every organization's events here. `installation` events
 * record, suspend or forget the installation; every other event is handled for the organization
 * that claimed its `installation.id`, and dropped when the installation is unknown, unclaimed or
 * suspended. The host it arrived on never decides.
 *
 * A delivery handled before (GitHub keeps `X-GitHub-Delivery` on a redelivery) is acknowledged and
 * does nothing (HALL-95). A new comment and an added label are keyed by what they are instead
 * (`githubEventKey`), so one that polling already handled (HALL-148) isn't handled again.
 * The handling itself is in lib/github-events.ts, shared with polling.
 */
export async function POST(request: Request) {
  const secret = await githubWebhookSecret();
  if (!secret) return Response.json({ error: "webhooks are not set up: set GITHUB_WEBHOOK_SECRET, or connect GitHub under Admin → Setup" }, { status: 503 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > MAX_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  if (!verifyWebhookSignature(secret, body, request.headers.get("x-hub-signature-256"))) {
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  const name = request.headers.get("x-github-event") ?? "";
  // A comment or label that polling may already have found is remembered by what it is, not by this delivery's id.
  const key = githubEventKey(name, payload) ?? deliveryKey(request.headers.get("x-github-delivery"), name, body);
  return onceDelivered("github", key, () => handleGitHubEvent(name, payload));
}

