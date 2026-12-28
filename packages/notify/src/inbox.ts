import {
  afterResolve,
  DEFAULT_SETTINGS,
  mergeIntoOpen,
  notificationEvent,
  planDelivery,
  type DeliveryChannel,
  type NotificationEvent,
  type NotificationSettings,
  type NotificationTier,
} from "@gustwork/core";
import { notificationMutes, notificationSettings, notifications, type Db } from "@gustwork/db";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import { whoCanOpen } from "./access";
import { channelConfigFor } from "./config";

export interface NotifyInput {
  event: NotificationEvent;
  /** Who to tell. Duplicates and nulls are ignored. */
  to: readonly (string | null | undefined)[];
  /** The person who caused the event: never notified about their own action. */
  actorId?: string | null;
  workspaceId: string;
  sessionId: string | null;
  runId: string | null;
  /** The comment behind a thread event. */
  commentId?: string | null;
  /** What it is about: the session title or run name. */
  title: string;
  /** The event in words: "Sam commented on Version 2". */
  latest: string;
  /** Detail, e.g. the agent's question. */
  body?: string;
  /** Path inside Gustwork. */
  href: string;
  now?: Date;
}

/** A person's settings, with defaults for anything they never set. */
export async function loadSettings(db: Db, userId: string): Promise<NotificationSettings> {
  const [row] = await db.select().from(notificationSettings).where(eq(notificationSettings.userId, userId));
  if (!row) return DEFAULT_SETTINGS;
  return {
    channels: row.channels as NotificationSettings["channels"],
    timezone: row.timezone,
    workStart: row.workStart,
    workEnd: row.workEnd,
    quietOutsideWorkHours: row.quietOutsideWorkHours,
  };
}

/**
 * Puts an event in each recipient's inbox and schedules its email and Slack
 * sends. Events on a session that already has an open item update that item.
 * Returns the ids of items with a send due now, so the caller can deliver
 * them without waiting for the next sweep.
 */
export async function notify(db: Db, input: NotifyInput, configured?: Record<DeliveryChannel, boolean>): Promise<string[]> {
  configured ??= await channelConfigFor(db);
  const now = input.now ?? new Date();
  const tier: NotificationTier = notificationEvent(input.event).tier;
  const groupKey = input.sessionId ? `session:${input.sessionId}` : `run:${input.runId ?? input.href}`;
  const wanted = [...new Set(input.to.filter((u): u is string => Boolean(u) && u !== input.actorId))];
  const canOpen = await whoCanOpen(db, input.workspaceId, wanted);
  const recipients = wanted.filter((u) => canOpen.has(u));
  const due: string[] = [];

  for (const userId of recipients) {
    if (input.sessionId) {
      const [muted] = await db
        .select({ userId: notificationMutes.userId })
        .from(notificationMutes)
        .where(and(eq(notificationMutes.userId, userId), eq(notificationMutes.sessionId, input.sessionId)));
      if (muted) continue;
    }
    const settings = await loadSettings(db, userId);
    const plan = planDelivery({ event: input.event, settings, now, configured });

    const id = await db.transaction(async (tx) => {
      const [open] = await tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.groupKey, groupKey), isNull(notifications.doneAt)))
        .limit(1)
        .for("update");
      if (!open) {
        const [row] = await tx
          .insert(notifications)
          .values({
            userId,
            event: input.event,
            events: [input.event],
            texts: { [input.event]: { latest: input.latest, body: input.body ?? "", href: input.href } },
            tier,
            groupKey,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            runId: input.runId,
            commentId: input.commentId ?? null,
            actorId: input.actorId ?? null,
            title: input.title,
            latest: input.latest,
            body: input.body ?? "",
            href: input.href,
            emailAt: plan.emailAt,
            slackAt: plan.slackAt,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: notifications.id, slackAt: notifications.slackAt });
        return row!.slackAt && row!.slackAt <= now ? row!.id : null;
      }
      const patch = mergeIntoOpen({ ...open, event: open.event as NotificationEvent }, { event: input.event, plan, now });
      const { takeBody, ...fields } = patch;
      await tx
        .update(notifications)
        .set({
          ...fields,
          // Read rows start over (mergeIntoOpen), and so do their kept words.
          texts: { ...(open.readAt ? {} : open.texts), [input.event]: { latest: input.latest, body: input.body ?? "", href: input.href } },
          ...(takeBody
            ? { latest: input.latest, body: input.body ?? "", href: input.href, runId: input.runId ?? open.runId, commentId: input.commentId ?? null, actorId: input.actorId ?? null }
            : {}),
          title: input.title,
          updatedAt: now,
        })
        .where(eq(notifications.id, open.id));
      return patch.slackAt && patch.slackAt <= now ? open.id : null;
    });
    if (id) due.push(id);
  }
  return due;
}

/**
 * Events that no longer need anyone (a question was answered, a review given). Open
 * items holding only those are marked done, which cancels their pending sends. Items
 * that also hold other events stay open for those: their words, count and pending
 * sends are recomputed for what is left (afterResolve), so nothing goes out about the
 * resolved event.
 */
export async function resolveNotifications(
  db: Db,
  where: { sessionId: string; events: NotificationEvent[]; userId?: string; now?: Date },
  configured?: Record<DeliveryChannel, boolean>,
) {
  configured ??= await channelConfigFor(db);
  const now = where.now ?? new Date();
  const rows = await db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.sessionId, where.sessionId),
        where.userId ? eq(notifications.userId, where.userId) : undefined,
        isNull(notifications.doneAt),
        sql`(${notifications.event} in ${where.events} or exists (select 1 from jsonb_array_elements_text(${notifications.events}) as e(v) where e.v in ${where.events}))`,
      ),
    );
  for (const row of rows) {
    const patch = afterResolve({ ...row, event: row.event as NotificationEvent }, where.events, { settings: await loadSettings(db, row.userId), now, configured });
    if (patch.done) {
      await db.update(notifications).set({ doneAt: now }).where(eq(notifications.id, row.id));
      continue;
    }
    const { done: _, ...fields } = patch;
    const texts = Object.fromEntries(Object.entries(row.texts).filter(([e]) => !where.events.includes(e as NotificationEvent)));
    await db.update(notifications).set({ ...fields, texts }).where(eq(notifications.id, row.id));
  }
}

/** Items whose snooze has ended come back as unread. */
export async function wakeSnoozed(db: Db, now = new Date()) {
  await db
    .update(notifications)
    .set({ snoozedUntil: null, readAt: null, updatedAt: now })
    .where(and(lte(notifications.snoozedUntil, now), isNull(notifications.doneAt)));
}
