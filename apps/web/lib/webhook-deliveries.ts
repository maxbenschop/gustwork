import "server-only";
import { createHash } from "node:crypto";
import { claimDelivery, finishDelivery, pruneDeliveries, releaseDelivery } from "@gustwork/db";
import { db } from "./db";

/**
 * The key a delivery is remembered by (HALL-95): the id the host sends with it when that id stays
 * the same on a retry or a manual redelivery, else a hash of the event name and the raw body,
 * which a redelivery repeats byte for byte.
 */
export function deliveryKey(id: string | null, event: string, body: Buffer): string {
  const sent = id?.trim();
  if (sent && sent.length <= 200) return sent;
  return `sha256:${createHash("sha256").update(event).update("\0").update(body).digest("hex")}`;
}

/**
 * Handles a webhook delivery once. A delivery that was handled before is acknowledged with 200 and
 * does nothing, so the host stops retrying it.
 *
 * Only a delivery that did something is remembered. One whose handling throws, or that is answered
 * with a `skipped` reason or an error status, is forgotten again: the host's retry of a failed
 * delivery must be handled, and so must a delivery an admin sends again after fixing why it was
 * skipped (a deployment for a repository that had no workspace yet). When forgetting fails too, or
 * the process stops mid-handling, the claim goes stale after two minutes and the next copy takes
 * it over (`claimDelivery`).
 *
 * A copy that arrives while the first is still being handled gets 503, so the host sends it again
 * rather than dropping an event whose first attempt may yet fail.
 *
 * `rememberSkipped` remembers a skipped delivery too: for one Gustwork made up itself (polling GitHub,
 * HALL-148), which nobody sends again after fixing the reason, and which the next pass would list again.
 *
 * Call it only after the signature or token check, so nobody else can use up a delivery's id.
 */
export async function onceDelivered(host: string, key: string, handle: () => Promise<Response>, opts: { rememberSkipped?: boolean } = {}): Promise<Response> {
  const claimedAt = new Date();
  const claim = await claimDelivery(db, host, key, claimedAt);
  if (claim === "handled") return Response.json({ ok: true, skipped: "already handled" });
  if (claim === "busy") return Response.json({ error: "this delivery is still being handled: send it again in a few minutes" }, { status: 503, headers: { "retry-after": "120" } });

  let response: Response;
  try {
    response = await handle();
  } catch (err) {
    await releaseDelivery(db, host, key, claimedAt).catch((e) => console.error("[webhooks] could not forget a failed delivery; it can be sent again in two minutes", e));
    throw err;
  }
  if (response.ok && (opts.rememberSkipped || !(await wasSkipped(response)))) {
    // Not recorded as handled: a copy sent after two minutes is handled again, as before HALL-95.
    await finishDelivery(db, host, key, claimedAt).catch((e) => console.error("[webhooks] could not record a delivery as handled", e));
    // Pruned here rather than by a job: one indexed delete per handled delivery.
    await pruneDeliveries(db).catch((e) => console.error("[webhooks] could not prune old deliveries", e));
  } else {
    await releaseDelivery(db, host, key, claimedAt).catch((e) => console.error("[webhooks] could not forget a skipped delivery; it can be sent again in two minutes", e));
  }
  return response;
}

/** Whether a route answered `{ skipped: "<why>" }`: it started and recorded nothing. */
async function wasSkipped(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.clone().json();
    return typeof body === "object" && body !== null && typeof (body as { skipped?: unknown }).skipped === "string";
  } catch {
    return false;
  }
}
