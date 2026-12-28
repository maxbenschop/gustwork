import { createHmac } from "node:crypto";
import { env } from "./env";

/**
 * Delivers a GitHub webhook to Gustwork, signed with the install's webhook secret. GitHub can't
 * reach an install on a CI runner, so the suite delivers the event for the real issue itself;
 * Gustwork checks the signature and handles it as it would GitHub's own delivery.
 */
export async function deliverGitHubEvent(event: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(payload);
  const res = await fetch(`${env.baseUrl}/api/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": crypto.randomUUID(),
      "x-hub-signature-256": `sha256=${createHmac("sha256", env.webhookSecret).update(body).digest("hex")}`,
    },
    body,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}
