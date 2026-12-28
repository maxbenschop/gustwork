import { becauseLine, DELIVERY_CHANNELS, itemHeadline, notificationEvent, TIER_RANK, type DeliveryChannel, type NotificationChannel, type NotificationEvent, type OutgoingNotification } from "@gustwork/core";
import { deliveryStatus, notifications, smtpSettings, users, workspaces, type Db } from "@gustwork/db";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { whoCanOpen } from "./access";
import { SmtpEmail } from "./email";
import { RecipientError } from "./slack";

/** How long to wait before retrying a failed send. */
export const RETRY_MS = 5 * 60_000;

type Row = typeof notifications.$inferSelect;

/** Turns an inbox row into what a channel sends. */
export function outgoing(row: Row, workspace: string | null, baseUrl: string): OutgoingNotification {
  const event = row.event as NotificationEvent;
  const info = notificationEvent(event);
  const url = `${baseUrl}/inbox/${row.id}`;
  return {
    event,
    tier: row.tier,
    reason: info.reason,
    title: row.title,
    headline: itemHeadline(event, row.events, row.latest),
    body: row.body,
    workspace,
    url,
    answerUrl: event === "agent_question" ? url : null,
    muteUrl: row.sessionId ? `${baseUrl}/inbox?mute=${row.sessionId}` : null,
    because: becauseLine(event),
  };
}

/**
 * Sends every due, unread item: one message per person per channel. Items are
 * claimed (sent_at set) before sending, so two workers never send the same
 * item; a failed send releases the claim and retries in RETRY_MS. While a
 * channel fails, delivery_status records it for the admin banner.
 */
export async function deliverDue(db: Db, channels: Partial<Record<DeliveryChannel, NotificationChannel>>, opts: { baseUrl: string; now?: Date; ids?: string[] }) {
  const now = opts.now ?? new Date();
  for (const name of DELIVERY_CHANNELS) {
    const channel = channels[name];
    if (!channel) continue;
    const dueCol = name === "email" ? notifications.emailAt : notifications.slackAt;
    const sentCol = name === "email" ? notifications.emailedAt : notifications.slackedAt;
    const mark = (sent: Date | null, due?: Date | null) =>
      name === "email" ? { emailedAt: sent, ...(due === undefined ? {} : { emailAt: due }) } : { slackedAt: sent, ...(due === undefined ? {} : { slackAt: due }) };

    const claimed = await db
      .update(notifications)
      .set(mark(now))
      .where(
        and(
          lte(dueCol, now),
          isNull(sentCol),
          isNull(notifications.readAt),
          isNull(notifications.doneAt),
          or(isNull(notifications.snoozedUntil), lte(notifications.snoozedUntil, now)),
          opts.ids ? inArray(notifications.id, opts.ids) : undefined,
        ),
      )
      .returning();
    if (!claimed.length) continue;

    const people = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, [...new Set(claimed.map((r) => r.userId))]));
    const wsIds = [...new Set(claimed.map((r) => r.workspaceId))];
    const wsNames = new Map(wsIds.length ? (await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, wsIds))).map((w) => [w.id, w.name]) : []);

    // Access may have changed since the item was recorded: never send what the person can no longer open.
    const allowed = new Set<string>();
    for (const wsId of new Set(claimed.map((r) => r.workspaceId))) {
      const ok = await whoCanOpen(db, wsId, [...new Set(claimed.filter((r) => r.workspaceId === wsId).map((r) => r.userId))]);
      for (const r of claimed) if (r.workspaceId === wsId && ok.has(r.userId)) allowed.add(r.id);
    }
    const blocked = claimed.filter((r) => !allowed.has(r.id)).map((r) => r.id);
    if (blocked.length) await db.update(notifications).set(mark(null, null)).where(inArray(notifications.id, blocked));

    let failure: string | null = null;
    for (const person of people) {
      const rows = claimed.filter((r) => r.userId === person.id && allowed.has(r.id)).sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.updatedAt.getTime() - a.updatedAt.getTime());
      const ids = rows.map((r) => r.id);
      if (!rows.length) continue;
      try {
        await channel.send(person, rows.map((r) => outgoing(r, wsNames.get(r.workspaceId) ?? null, opts.baseUrl)));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof RecipientError) {
          // This person can't be reached here; the item stays in their inbox. Don't flag the whole channel.
          console.warn(`[notify] ${name}: ${message}`);
          await db.update(notifications).set(mark(null, null)).where(inArray(notifications.id, ids));
          continue;
        }
        failure = message;
        console.error(`[notify] ${name} delivery failed: ${message}`);
        await db.update(notifications).set(mark(null, new Date(now.getTime() + RETRY_MS))).where(inArray(notifications.id, ids));
      }
    }
    // An organization's own mail server is its own business: its failures go on its settings row
    // (Admin → Security), not in the install-wide status other organizations' admins see.
    if (channel instanceof SmtpEmail && channel.organizationId) await recordStoredHealth(db, channel.organizationId, failure, now);
    else await recordHealth(db, name, failure, now);
  }
}

async function recordStoredHealth(db: Db, organizationId: string, error: string | null, now: Date) {
  await db
    .update(smtpSettings)
    .set(error ? { failingSince: sql`coalesce(${smtpSettings.failingSince}, ${now})`, lastError: error.slice(0, 500) } : { failingSince: null, lastError: null })
    .where(eq(smtpSettings.organizationId, organizationId));
}

async function recordHealth(db: Db, channel: DeliveryChannel, error: string | null, now: Date) {
  if (error) {
    await db
      .insert(deliveryStatus)
      .values({ channel, failingSince: now, lastError: error.slice(0, 500), updatedAt: now })
      .onConflictDoUpdate({ target: deliveryStatus.channel, set: { failingSince: sql`coalesce(${deliveryStatus.failingSince}, ${now})`, lastError: error.slice(0, 500), updatedAt: now } });
  } else {
    await db.update(deliveryStatus).set({ failingSince: null, lastError: null, updatedAt: now }).where(eq(deliveryStatus.channel, channel));
  }
}
