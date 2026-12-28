/**
 * Which webhook deliveries were already handled (HALL-95). Code hosts and trackers send a delivery
 * again when the first attempt timed out or failed, and an admin can redeliver one by hand; without
 * this a redelivered issue event starts a second run or plan turn.
 *
 * A delivery is claimed before it is handled and marked handled afterwards. Only a handled one is
 * skipped for good: a claim that was never finished (the process stopped, the database dropped
 * before the claim could be given back) can be taken over once it is stale, so the host's retry of
 * a delivery that did nothing is never lost.
 */
import { and, eq, isNull, lt } from "drizzle-orm";
import type { Db } from "./index";
import { webhookDeliveries } from "./schema";

/** Hosts redeliver for a few days at most (GitHub: three). */
export const DELIVERY_RETENTION_MS = 7 * 86_400_000;
/** How long an unfinished claim holds. Hosts give up on a delivery after 10 to 30 seconds, so handling that is still going after this has died. */
export const DELIVERY_STALE_MS = 2 * 60_000;

type Handle = Pick<Db, "insert" | "select" | "update" | "delete">;

/**
 * - `claimed`: the caller handles the delivery, then calls `finishDelivery` or `releaseDelivery` with the same `now`.
 * - `handled`: it was handled before; acknowledge it and do nothing.
 * - `busy`: another copy is being handled right now; ask the host to send it again later.
 */
export type DeliveryClaim = "claimed" | "handled" | "busy";

/**
 * Claims a delivery for handling. The claim is one statement, so of two copies arriving together
 * exactly one gets `claimed`. `now` names the claim: pass the same value when finishing or
 * releasing it.
 */
export async function claimDelivery(db: Handle, host: string, deliveryId: string, now = new Date()): Promise<DeliveryClaim> {
  const claimed = await db
    .insert(webhookDeliveries)
    .values({ host, deliveryId, receivedAt: now })
    .onConflictDoUpdate({
      target: [webhookDeliveries.host, webhookDeliveries.deliveryId],
      set: { receivedAt: now },
      setWhere: and(isNull(webhookDeliveries.handledAt), lt(webhookDeliveries.receivedAt, new Date(now.getTime() - DELIVERY_STALE_MS))),
    })
    .returning({ host: webhookDeliveries.host });
  if (claimed.length) return "claimed";
  const [row] = await db.select({ handledAt: webhookDeliveries.handledAt }).from(webhookDeliveries).where(sameDelivery(host, deliveryId));
  // No row: the copy that held it just gave it back. The host's next attempt claims it.
  return row?.handledAt ? "handled" : "busy";
}

/** Marks a claimed delivery as handled: from now on a copy of it is acknowledged and does nothing. */
export async function finishDelivery(db: Handle, host: string, deliveryId: string, claimedAt: Date, now = new Date()): Promise<void> {
  await db.update(webhookDeliveries).set({ handledAt: now }).where(ownClaim(host, deliveryId, claimedAt));
}

/**
 * Forgets a claimed delivery that did nothing (its handling failed, or it was skipped), so the
 * next copy of it is handled. Leaves a claim that someone else took over in the meantime.
 */
export async function releaseDelivery(db: Handle, host: string, deliveryId: string, claimedAt: Date): Promise<void> {
  await db.delete(webhookDeliveries).where(ownClaim(host, deliveryId, claimedAt));
}

/** Drops deliveries older than a week. Housekeeping: a caller must not let its failure fail a delivery. */
export async function pruneDeliveries(db: Handle, now = new Date()): Promise<void> {
  await db.delete(webhookDeliveries).where(lt(webhookDeliveries.receivedAt, new Date(now.getTime() - DELIVERY_RETENTION_MS)));
}

const sameDelivery = (host: string, deliveryId: string) => and(eq(webhookDeliveries.host, host), eq(webhookDeliveries.deliveryId, deliveryId));
const ownClaim = (host: string, deliveryId: string, claimedAt: Date) => and(sameDelivery(host, deliveryId), eq(webhookDeliveries.receivedAt, claimedAt), isNull(webhookDeliveries.handledAt));
