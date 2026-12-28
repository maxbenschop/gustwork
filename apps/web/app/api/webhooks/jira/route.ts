import { isHosted } from "@gustwork/db";
import { jiraConfig, JiraTracker, parseJiraWebhook, verifyJiraSignature } from "@gustwork/trackers";
import { readBody, startFromTicket, webhookResponse } from "@/lib/ticket-webhooks";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/**
 * Jira's admin webhook (docs/issue-trackers.md): the `gustwork` and `gustwork:flaky` labels and
 * `/gustwork …` comments start work. Nobody is signed in here: the delivery is trusted only because
 * its `X-Hub-Signature` matches GUSTWORK_JIRA_WEBHOOK_SECRET, checked against the raw body before
 * anything is parsed, and it is refused when its timestamp is more than five minutes off.
 */
export async function POST(request: Request) {
  // One Jira connection per install: not offered on hosted Gustwork, where it would be shared (docs/hosted.md, "Out of scope").
  if (isHosted()) return Response.json({ error: "Jira isn't available on hosted Gustwork" }, { status: 404 });
  const config = jiraConfig();
  if (!config) return Response.json({ error: "Jira isn't connected: set GUSTWORK_JIRA_URL, GUSTWORK_JIRA_EMAIL, GUSTWORK_JIRA_API_TOKEN and GUSTWORK_JIRA_WEBHOOK_SECRET" }, { status: 503 });
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!verifyJiraSignature(config.webhookSecret, body, request.headers.get("x-hub-signature"))) return Response.json({ error: "invalid signature" }, { status: 401 });

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  // Jira keeps `X-Atlassian-Webhook-Identifier` across its retries of one delivery (HALL-95).
  return onceDelivered("jira", deliveryKey(request.headers.get("x-atlassian-webhook-identifier"), "", body), async () => {
    const tracker = new JiraTracker(config);
    const parsed = parseJiraWebhook(payload, { now: Date.now(), selfId: await tracker.selfId() });
    if ("ignored" in parsed) return Response.json({ ok: true, skipped: parsed.ignored });
    return webhookResponse(await startFromTicket(tracker, parsed.trigger));
  });
}
