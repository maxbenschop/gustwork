import "server-only";
import { deliveryStatus, notifications, smtpSettings } from "@gustwork/db";
import { and, count, eq, isNotNull, isNull, lte, or } from "drizzle-orm";
import { inVisibleWorkspaces } from "./access";
import { db } from "./db";

/** Items you haven't dealt with: not done and not snoozed (a snooze that has ended counts as back). */
export const openItems = (userId: string, now = new Date()) =>
  and(eq(notifications.userId, userId), isNull(notifications.doneAt), or(isNull(notifications.snoozedUntil), lte(notifications.snoozedUntil, now)));

/** The number on the sidebar's Inbox link: unread Needs you items, in workspaces you can still open. */
export async function needsYouCount(userId: string): Promise<number> {
  const scope = await inVisibleWorkspaces(notifications.workspaceId);
  const [row] = await db
    .select({ n: count() })
    .from(notifications)
    .where(and(openItems(userId), eq(notifications.tier, "needs_you"), isNull(notifications.readAt), scope));
  return row?.n ?? 0;
}

/**
 * Channels currently failing to deliver, for the admin banner: the install's (delivery_status), and
 * the organization's own mail server (Admin → Security), whose failures only its admins see.
 */
export async function failingChannels(): Promise<{ channel: "email" | "slack"; failingSince: Date; lastError: string | null }[]> {
  const [install, own] = await Promise.all([
    db.select().from(deliveryStatus).where(isNotNull(deliveryStatus.failingSince)),
    process.env.GUSTWORK_SMTP_URL?.trim() ? [] : db.select({ failingSince: smtpSettings.failingSince, lastError: smtpSettings.lastError }).from(smtpSettings).where(isNotNull(smtpSettings.failingSince)),
  ]);
  const out = install.map((r) => ({ channel: r.channel, failingSince: r.failingSince!, lastError: r.lastError }));
  for (const r of own) if (!out.some((o) => o.channel === "email")) out.push({ channel: "email", failingSince: r.failingSince!, lastError: r.lastError });
  return out;
}
