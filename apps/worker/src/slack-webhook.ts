import { SLACK_WEBHOOK } from "@gustwork/db";
import { tenantFetch } from "@gustwork/egress";

type Log = (message: string) => void;

/**
 * Posts a budget alert to the Slack incoming webhook an admin saved on the budget. The URL is
 * the tenant's, so on hosted the request goes through the guarded fetch (docs/hosted.md section 3).
 * Never throws: an alert that cannot be delivered is logged. Resolves true when Slack took it.
 *
 * The URL is a secret (whoever has it can post), so it never goes into the log, also not inside
 * an error's own message ("Failed to parse URL from …").
 */
export async function postSlackWebhook(url: string, text: string, log: Log = (m) => console.warn(m)): Promise<boolean> {
  try {
    const res = await tenantFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) log(`[budget] Slack webhook returned ${res.status}`);
    return res.ok;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[budget] Slack webhook failed: ${url ? message.split(url).join("[the webhook URL]") : message}`);
    return false;
  }
}

/**
 * Posts a budget alert to the webhook stored on the budget, after reading it (`openSecret`, which
 * follows a reference to an external secret store). Whatever was stored or a reference now names
 * must be a Slack webhook: anything else is not posted to and not logged, because a reference
 * that names the wrong secret would otherwise send the alert elsewhere or print that secret.
 */
export async function postBudgetAlert(webhook: string, text: string, log: Log = (m) => console.warn(m)): Promise<boolean> {
  if (!SLACK_WEBHOOK.test(webhook)) {
    log("[budget] The budget's Slack webhook is not a https://hooks.slack.com/ URL, so the alert was not posted. If it is a reference to an external secret store, check what the reference names.");
    return false;
  }
  return postSlackWebhook(webhook, text, log);
}
