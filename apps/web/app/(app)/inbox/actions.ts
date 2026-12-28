"use server";

import { compactChannels, DELIVERY_CHANNELS, isValidTimezone, NOTIFICATION_EVENTS, nextWorkStart, type NotificationSettings } from "@gustwork/core";
import { notificationMutes, notificationSettings, notifications, sessions } from "@gustwork/db";
import { channelConfigFor } from "@gustwork/notify/config";
import { loadSettings } from "@gustwork/notify/inbox";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { type ActionResult, attempt } from "@/lib/result";

/*
 * Inbox and notification settings. Everyone manages their own notifications,
 * whatever their role, so these actions need no permission: every query is
 * scoped to the current person's id, so they can't touch anyone else's.
 */

const mine = (userId: string, ids: string[]) => and(eq(notifications.userId, userId), inArray(notifications.id, ids));
const refresh = () => revalidatePath("/", "layout");

/** "Mark done" (e): leaves the inbox and cancels any pending email or Slack message. */
export async function markDone(ids: string[]) {
  return attempt(async () => {
    const me = await currentUser();
    if (!ids.length) return;
    await db.update(notifications).set({ doneAt: new Date(), readAt: new Date(), emailAt: null, slackAt: null }).where(mine(me.id, ids));
    refresh();
  });
}

/** Brings a done item back to the inbox. */
export async function markNotDone(id: string) {
  return attempt(async () => {
    const me = await currentUser();
    await db.update(notifications).set({ doneAt: null }).where(mine(me.id, [id]));
    refresh();
  });
}

/** Read means seen: pending email and Slack sends for the item are cancelled. */
export async function markRead(ids: string[]) {
  return attempt(async () => {
    const me = await currentUser();
    if (!ids.length) return;
    await db.update(notifications).set({ readAt: new Date(), emailAt: null, slackAt: null }).where(and(mine(me.id, ids), isNull(notifications.readAt)));
    refresh();
  });
}

export async function markUnread(id: string) {
  return attempt(async () => {
    const me = await currentUser();
    await db.update(notifications).set({ readAt: null }).where(mine(me.id, [id]));
    refresh();
  });
}

/** "Snooze" (s): hidden until your next work day starts, then back as unread. Snoozing counts as seeing it, so nothing is sent meanwhile. */
export async function snooze(id: string) {
  return attempt(async () => {
    const me = await currentUser();
    const until = nextWorkStart(new Date(), await loadSettings(db, me.id));
    await db.update(notifications).set({ snoozedUntil: until, emailAt: null, slackAt: null }).where(mine(me.id, [id]));
    refresh();
  });
}

/** "Mute this session": no more notifications from it; its open item is marked done. */
export async function muteSession(sessionId: string) {
  return attempt(async () => {
    const me = await currentUser();
    // Only one you can open: the settings page names every session you muted.
    const [session] = await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.id, sessionId), await inVisibleWorkspaces(sessions.workspaceId)));
    if (!session) throw new Error("session not found");
    await db.insert(notificationMutes).values({ userId: me.id, sessionId }).onConflictDoNothing();
    await db
      .update(notifications)
      .set({ doneAt: new Date() })
      .where(and(eq(notifications.userId, me.id), eq(notifications.sessionId, sessionId), isNull(notifications.doneAt)));
    refresh();
    redirect("/inbox");
  });
}

export async function unmuteSession(sessionId: string) {
  return attempt(async () => {
    const me = await currentUser();
    await db.delete(notificationMutes).where(and(eq(notificationMutes.userId, me.id), eq(notificationMutes.sessionId, sessionId)));
    refresh();
  });
}

const minutes = (hhmm: string, fallback: number) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return fallback;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : fallback;
};

/**
 * Saves the settings table. Only changes from the defaults are stored, so rows
 * keep saying "Default". Channels this install hasn't set up keep whatever was
 * stored before, because their checkboxes aren't shown.
 */
export async function saveNotificationSettings(fd: FormData) {
  return attempt(async () => {
    const me = await currentUser();
    const before = await loadSettings(db, me.id);
    const configured = await channelConfigFor(db);
    const channels: NotificationSettings["channels"] = {};
    for (const e of NOTIFICATION_EVENTS) {
      for (const ch of DELIVERY_CHANNELS) {
        const value = configured[ch] ? fd.has(`${ch}:${e.id}`) : before.channels[e.id]?.[ch];
        if (value !== undefined) (channels[e.id] ??= {})[ch] = value;
      }
    }
    const tz = String(fd.get("timezone") ?? "").trim();
    const values = {
      channels: compactChannels(channels),
      timezone: tz && isValidTimezone(tz) ? tz : before.timezone,
      workStart: minutes(String(fd.get("workStart") ?? ""), before.workStart),
      workEnd: minutes(String(fd.get("workEnd") ?? ""), before.workEnd),
      quietOutsideWorkHours: fd.has("quiet"),
      updatedAt: new Date(),
    };
    await db.insert(notificationSettings).values({ userId: me.id, ...values }).onConflictDoUpdate({ target: notificationSettings.userId, set: values });
    revalidatePath("/account/notifications");
    redirect("/account/notifications?saved=1");
  });
}
