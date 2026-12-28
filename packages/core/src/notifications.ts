/**
 * Notifications policy. Pure functions only: which events exist, how urgent
 * each is, who gets told on which channel and when. Recording and delivery
 * live in @gustwork/notify; the inbox UI lives in apps/web.
 *
 * Three tiers (docs/notifications.md):
 * - Needs you: inbox, Slack right away, email if still unread after 10 minutes.
 * - Updates: inbox, Slack batched over 5 minutes, email as a digest at the start of the work day.
 * - FYI: inbox only, unless you turn more on.
 * Outside work hours only Needs you is sent (on by default); the rest waits for the next work day.
 */

export const NOTIFICATION_TIERS = ["needs_you", "updates", "fyi"] as const;
export type NotificationTier = (typeof NOTIFICATION_TIERS)[number];

export const TIER_LABEL: Record<NotificationTier, string> = { needs_you: "Needs you", updates: "Updates", fyi: "FYI" };

export const NOTIFICATION_EVENTS = [
  { id: "agent_question", label: "An agent asked you a question", tier: "needs_you", reason: "Needs you", because: "you started the run that asked it" },
  { id: "run_blocked", label: "A run needs you (failed, or CI still failing after the fix rounds)", tier: "needs_you", reason: "Needs you", because: "you started this run" },
  { id: "deploy_failed", label: "A change from your run failed to deploy or was rolled back", tier: "needs_you", reason: "Deploy", because: "you started the run that made this change" },
  { id: "review_requested", label: "Someone asked you to review a plan", tier: "needs_you", reason: "Review requested", because: "you were asked to review this plan" },
  { id: "plan_reviewed", label: "Your plan was approved, or changes were requested", tier: "updates", reason: "Reviewed", because: "you wrote this version of the plan" },
  { id: "mention", label: "Someone mentioned you", tier: "updates", reason: "Mentioned", because: "you were mentioned" },
  { id: "reply", label: "Someone replied to your thread", tier: "updates", reason: "Replied", because: "you started this thread" },
  { id: "plan_comment", label: "Someone commented on your plan", tier: "updates", reason: "Commented", because: "you wrote this version of the plan" },
  { id: "budget_alert", label: "A budget you're responsible for reached an alert level", tier: "updates", reason: "Budget", because: "you lead the team or manage budgets" },
  { id: "credential_expiring", label: "The code host's access token or secret is about to expire", tier: "updates", reason: "Expiring", because: "you are an owner of this Gustwork" },
  { id: "run_succeeded", label: "A run finished", tier: "fyi", reason: "Finished", because: "you started this run" },
  { id: "plan_version", label: "A new version of a plan you commented on", tier: "fyi", reason: "New version", because: "you commented on this plan" },
] as const satisfies readonly { id: string; label: string; tier: NotificationTier; reason: string; because: string }[];

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number]["id"];
export type NotificationEventInfo = (typeof NOTIFICATION_EVENTS)[number];

const EVENT = new Map<string, NotificationEventInfo>(NOTIFICATION_EVENTS.map((e) => [e.id, e]));
export const isNotificationEvent = (e: string): e is NotificationEvent => EVENT.has(e);
export function notificationEvent(e: string): NotificationEventInfo {
  const info = EVENT.get(e);
  if (!info) throw new Error(`unknown notification event "${e}"`);
  return info;
}

export const TIER_RANK: Record<NotificationTier, number> = { needs_you: 0, updates: 1, fyi: 2 };
/** The more urgent of two tiers. */
export const higherTier = (a: NotificationTier, b: NotificationTier): NotificationTier => (TIER_RANK[a] <= TIER_RANK[b] ? a : b);

export type DeliveryChannel = "email" | "slack";
export const DELIVERY_CHANNELS: readonly DeliveryChannel[] = ["email", "slack"];

/** Which channels a tier uses until the person changes it. The inbox is always on. */
export const DEFAULT_CHANNELS: Record<NotificationTier, Record<DeliveryChannel, boolean>> = {
  needs_you: { email: true, slack: true },
  updates: { email: true, slack: true },
  fyi: { email: false, slack: false },
};

/** One person's settings. Only the channels they changed are stored; everything else is the default. */
export interface NotificationSettings {
  channels: Partial<Record<NotificationEvent, Partial<Record<DeliveryChannel, boolean>>>>;
  /** IANA name, e.g. "Europe/Amsterdam". Null until confirmed; UTC is used meanwhile. */
  timezone: string | null;
  /** Minutes after local midnight. */
  workStart: number;
  workEnd: number;
  /** Outside work hours, only send Needs you. */
  quietOutsideWorkHours: boolean;
}

export const DEFAULT_SETTINGS: NotificationSettings = {
  channels: {},
  timezone: null,
  workStart: 9 * 60,
  workEnd: 18 * 60,
  quietOutsideWorkHours: true,
};

/** Whether an event goes to a channel for this person, and whether that is still the default. */
export function channelSetting(settings: NotificationSettings, event: NotificationEvent, channel: DeliveryChannel): { on: boolean; isDefault: boolean } {
  const override = settings.channels[event]?.[channel];
  const fallback = DEFAULT_CHANNELS[notificationEvent(event).tier][channel];
  return override === undefined ? { on: fallback, isDefault: true } : { on: override, isDefault: override === fallback };
}

/** Drops overrides that equal the default, so rows keep showing "Default" until really changed. */
export function compactChannels(channels: NotificationSettings["channels"]): NotificationSettings["channels"] {
  const out: NotificationSettings["channels"] = {};
  for (const [event, byChannel] of Object.entries(channels) as [NotificationEvent, Partial<Record<DeliveryChannel, boolean>>][]) {
    if (!isNotificationEvent(event)) continue;
    const tier = notificationEvent(event).tier;
    for (const ch of DELIVERY_CHANNELS) {
      const v = byChannel?.[ch];
      if (v !== undefined && v !== DEFAULT_CHANNELS[tier][ch]) (out[event] ??= {})[ch] = v;
    }
  }
  return out;
}

export const isValidTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Minutes after local midnight in a time zone. */
export function localMinutes(now: Date, timezone: string | null): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone && isValidTimezone(timezone) ? timezone : "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

export function isWorkHours(now: Date, s: Pick<NotificationSettings, "timezone" | "workStart" | "workEnd">): boolean {
  const m = localMinutes(now, s.timezone);
  // A window may wrap midnight (e.g. 22:00-06:00 for a night shift).
  return s.workStart <= s.workEnd ? m >= s.workStart && m < s.workEnd : m >= s.workStart || m < s.workEnd;
}

/** The next moment the work day starts, strictly after `now` (to the minute). */
export function nextWorkStart(now: Date, s: Pick<NotificationSettings, "timezone" | "workStart">): Date {
  const m = localMinutes(now, s.timezone);
  const delta = s.workStart > m ? s.workStart - m : 1440 - m + s.workStart;
  const at = new Date(now.getTime() + delta * 60_000);
  at.setUTCSeconds(0, 0);
  return at;
}

export const MINUTE = 60_000;
/** Needs you: email only if the item is still unread this long after it arrived. */
export const EMAIL_GRACE_MS = 10 * MINUTE;
/** Updates and FYI: events on the same item within this window go out as one message. */
export const BATCH_WINDOW_MS = 5 * MINUTE;

/** When to send each channel, or null for not at all. */
export interface DeliveryPlan {
  emailAt: Date | null;
  slackAt: Date | null;
}

/**
 * When an event should go out on each channel for one person. `configured`
 * says which channels this install has set up; unconfigured channels are never
 * scheduled (the settings page shows them as "Not set up").
 */
export function planDelivery(input: {
  event: NotificationEvent;
  settings: NotificationSettings;
  now: Date;
  configured: Record<DeliveryChannel, boolean>;
}): DeliveryPlan {
  const { event, settings, now, configured } = input;
  const tier = notificationEvent(event).tier;
  const on = (ch: DeliveryChannel) => configured[ch] && channelSetting(settings, event, ch).on;
  const at = (ms: number) => new Date(now.getTime() + ms);

  if (tier === "needs_you") {
    return { slackAt: on("slack") ? now : null, emailAt: on("email") ? at(EMAIL_GRACE_MS) : null };
  }
  const quiet = settings.quietOutsideWorkHours && !isWorkHours(now, settings);
  const digest = nextWorkStart(now, settings);
  const slackAt = quiet ? digest : at(BATCH_WINDOW_MS);
  return { slackAt: on("slack") ? slackAt : null, emailAt: on("email") ? digest : null };
}

/** The open inbox item an event would join, as far as merging is concerned. */
export interface OpenItem {
  event: NotificationEvent;
  /** One entry per event merged into the item since it was opened (or last read), oldest first. */
  events: readonly string[];
  tier: NotificationTier;
  count: number;
  readAt: Date | null;
  snoozedUntil: Date | null;
  emailAt: Date | null;
  emailedAt: Date | null;
  slackAt: Date | null;
  slackedAt: Date | null;
}

export type MergePatch = Omit<OpenItem, "event" | "events"> & { event: NotificationEvent; events: string[]; takeBody: boolean };

/** How many merged events an item remembers (its count keeps going past this). */
export const MAX_EVENTS = 100;

const earliest = (a: Date | null, b: Date | null) => (a && b ? (a < b ? a : b) : (a ?? b));

/**
 * One row per session: a new event updates the open item instead of adding a
 * row. The more urgent reason wins; a Needs you event wakes a snoozed item.
 * Pending sends keep their earlier time, and a channel that sent within the
 * batch window waits for the window to close, so five comments in four minutes
 * reach you as one message.
 *
 * An item you have read starts over: you've seen what it said, so its old
 * reason, count and pending sends no longer apply and only the new event's
 * plan counts. (Otherwise an email due before you read it would go out the
 * moment anything else happened on the session, at any hour.)
 */
export function mergeIntoOpen(open: OpenItem, incoming: { event: NotificationEvent; plan: DeliveryPlan; now: Date }): MergePatch {
  const { event, plan, now } = incoming;
  const tier = notificationEvent(event).tier;
  const snoozedUntil = tier === "needs_you" || (open.snoozedUntil && open.snoozedUntil <= now) ? null : open.snoozedUntil;
  if (open.readAt) {
    return { event, events: [event], tier, takeBody: true, count: 1, readAt: null, snoozedUntil, emailAt: plan.emailAt, emailedAt: null, slackAt: plan.slackAt, slackedAt: null };
  }
  const urgent = TIER_RANK[tier] <= TIER_RANK[open.tier];
  const reschedule = (pendingAt: Date | null, sentAt: Date | null, nextAt: Date | null): { at: Date | null; sent: Date | null } => {
    if (!nextAt) return { at: pendingAt, sent: sentAt };
    if (!sentAt) return { at: earliest(pendingAt, nextAt), sent: null };
    // Already sent once: send again, but not inside the batch window unless this event is more urgent.
    const windowEnds = new Date(sentAt.getTime() + BATCH_WINDOW_MS);
    const at = tier === "needs_you" && TIER_RANK[tier] < TIER_RANK[open.tier] ? nextAt : nextAt < windowEnds ? windowEnds : nextAt;
    return { at, sent: null };
  };
  const email = reschedule(open.emailAt, open.emailedAt, plan.emailAt);
  const slack = reschedule(open.slackAt, open.slackedAt, plan.slackAt);
  return {
    event: urgent ? event : open.event,
    events: [...open.events, event].slice(-MAX_EVENTS),
    tier: higherTier(tier, open.tier),
    takeBody: urgent,
    count: open.count + 1,
    readAt: null,
    snoozedUntil,
    emailAt: email.at,
    emailedAt: email.sent,
    slackAt: slack.at,
    slackedAt: slack.sent,
  };
}

const NOUN: Record<NotificationEvent, [one: string, many: string]> = {
  agent_question: ["question from the agent", "questions from the agent"],
  run_blocked: ["run needs you", "runs need you"],
  deploy_failed: ["failed deploy", "failed deploys"],
  review_requested: ["review request", "review requests"],
  plan_reviewed: ["new review", "new reviews"],
  mention: ["mention", "mentions"],
  reply: ["new reply", "new replies"],
  plan_comment: ["new comment", "new comments"],
  budget_alert: ["budget alert", "budget alerts"],
  credential_expiring: ["expiry warning", "expiry warnings"],
  run_succeeded: ["run finished", "runs finished"],
  plan_version: ["new plan version", "new plan versions"],
};
const counted = (event: NotificationEvent, n: number) => `${n} ${NOUN[event][n === 1 ? 0 : 1]}`;

/**
 * The headline for an item: the latest event in words when there is one, otherwise each
 * kind counted on its own, the item's own event first: "Run needs you · 4 new comments",
 * "3 runs need you". `latest` describes `event`.
 */
export function itemHeadline(event: NotificationEvent, events: readonly string[], latest: string): string {
  const tally = new Map<NotificationEvent, number>();
  for (const e of events.length ? events : [event]) if (isNotificationEvent(e)) tally.set(e, (tally.get(e) ?? 0) + 1);
  const own = tally.get(event) ?? 1;
  tally.delete(event);
  const rest = [...tally].sort(([a], [b]) => TIER_RANK[notificationEvent(a).tier] - TIER_RANK[notificationEvent(b).tier]).map(([e, n]) => counted(e, n));
  return [own === 1 ? latest : counted(event, own), ...rest].join(" · ");
}

/** The most urgent of some events; the latest one among equals. */
export function topEvent(events: readonly NotificationEvent[]): NotificationEvent {
  return events.reduce((a, b) => (TIER_RANK[notificationEvent(b).tier] <= TIER_RANK[notificationEvent(a).tier] ? b : a));
}

/** The words for one kind of event on an item, kept so the item can show it again. */
export interface EventText {
  latest: string;
  body: string;
  href: string;
}

/** An open item as `afterResolve` needs it. */
export interface ResolvableItem {
  event: NotificationEvent;
  events: readonly string[];
  texts: Partial<Record<string, EventText>>;
  latest: string;
  body: string;
  href: string;
  emailedAt: Date | null;
  slackedAt: Date | null;
}

export type ResolvePatch =
  | { done: true }
  | ({ done: false; event: NotificationEvent; events: NotificationEvent[]; tier: NotificationTier; count: number } & EventText & DeliveryPlan);

/**
 * Some events on an item no longer need anyone (a question was answered). With nothing
 * left, the item is done, which cancels its sends. Otherwise it shows the most urgent
 * event left, with that event's own words and count, and its pending sends are planned
 * again for that event (so a comment left on an answered question waits for the digest
 * and quiet hours like any comment). A channel that already sent stays sent.
 */
export function afterResolve(
  item: ResolvableItem,
  resolved: readonly NotificationEvent[],
  ctx: { settings: NotificationSettings; now: Date; configured: Record<DeliveryChannel, boolean> },
): ResolvePatch {
  const left = (item.events.length ? item.events : [item.event]).filter((e): e is NotificationEvent => isNotificationEvent(e) && !resolved.includes(e));
  if (!left.length) return { done: true };
  const event = topEvent(left);
  // The item's words describe `item.event`; for any other event, use what was kept for it.
  const text: EventText = event === item.event ? { latest: item.latest, body: item.body, href: item.href } : (item.texts[event] ?? { latest: counted(event, 1), body: "", href: item.href });
  const plan = planDelivery({ event, settings: ctx.settings, now: ctx.now, configured: ctx.configured });
  return {
    done: false,
    event,
    events: left,
    tier: notificationEvent(event).tier,
    count: left.length,
    ...text,
    emailAt: item.emailedAt ? null : plan.emailAt,
    slackAt: item.slackedAt ? null : plan.slackAt,
  };
}

/** "You're getting this because you started this run." */
export const becauseLine = (event: NotificationEvent) => `You're getting this because ${notificationEvent(event).because}.`;
