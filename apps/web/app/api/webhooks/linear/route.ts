import { isHosted } from "@gustwork/db";
import { linearConfig, LinearTracker, parseLinearWebhook, verifyLinearSignature } from "@gustwork/trackers";
import { readBody, startFromTicket, webhookResponse } from "@/lib/ticket-webhooks";
import { deliveryKey, onceDelivered } from "@/lib/webhook-deliveries";

/**
 * Linear's workspace webhook (docs/issue-trackers.md): the `gustwork` and `gustwork:flaky` labels and
 * `/gustwork …` comments start work. Nobody is signed in here: the delivery is trusted only because
 * its signature matches GUSTWORK_LINEAR_WEBHOOK_SECRET, checked against the raw body before anything
 * is parsed, and it is refused when its timestamp is more than five minutes off.
 */
export async function POST(request: Request) {
  // One Linear connection per install: not offered on hosted Gustwork, where it would be shared (docs/hosted.md, "Out of scope").
  if (isHosted()) return Response.json({ error: "Linear isn't available on hosted Gustwork" }, { status: 404 });
  const config = linearConfig();
  if (!config) return Response.json({ error: "Linear isn't connected: set GUSTWORK_LINEAR_API_KEY and GUSTWORK_LINEAR_WEBHOOK_SECRET" }, { status: 503 });
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!verifyLinearSignature(config.webhookSecret, body, request.headers.get("linear-signature"))) return Response.json({ error: "invalid signature" }, { status: 401 });

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return Response.json({ error: "body is not JSON" }, { status: 400 });
  }
  // `Linear-Delivery` names the delivery (HALL-95).
  return onceDelivered("linear", deliveryKey(request.headers.get("linear-delivery"), "", body), async () => {
    const tracker = new LinearTracker({ apiKey: config.apiKey });
    const parsed = parseLinearWebhook(payload, { now: Date.now(), selfId: await tracker.selfId() });
    if ("ignored" in parsed) return Response.json({ ok: true, skipped: parsed.ignored });
    return webhookResponse(await startFromTicket(tracker, parsed.trigger));
  });
}
