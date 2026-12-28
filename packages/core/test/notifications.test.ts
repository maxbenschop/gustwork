import { describe, expect, it } from "vitest";
import {
  BATCH_WINDOW_MS,
  DEFAULT_SETTINGS,
  EMAIL_GRACE_MS,
  channelSetting,
  compactChannels,
  isWorkHours,
  afterResolve,
  itemHeadline,
  mergeIntoOpen,
  nextWorkStart,
  planDelivery,
  type NotificationSettings,
  type OpenItem,
} from "../src/notifications";

const both = { email: true, slack: true };
const amsterdam: NotificationSettings = { ...DEFAULT_SETTINGS, timezone: "Europe/Amsterdam" };
// 30 Nov 2026 is winter time: Amsterdam is UTC+1.
const at = (utc: string) => new Date(`2026-11-30T${utc}:00Z`);
const MIN = 60_000;

describe("work hours", () => {
  it("reads the clock in the person's time zone", () => {
    expect(isWorkHours(at("08:30"), amsterdam)).toBe(true); // 09:30 local
    expect(isWorkHours(at("07:30"), amsterdam)).toBe(false); // 08:30 local
    expect(isWorkHours(at("17:00"), amsterdam)).toBe(false); // 18:00 local, end is exclusive
  });

  it("uses UTC until a time zone is set", () => {
    expect(isWorkHours(at("08:30"), DEFAULT_SETTINGS)).toBe(false);
    expect(isWorkHours(at("09:00"), DEFAULT_SETTINGS)).toBe(true);
  });

  it("handles a window across midnight", () => {
    const night = { ...DEFAULT_SETTINGS, workStart: 22 * 60, workEnd: 6 * 60 };
    expect(isWorkHours(at("23:00"), night)).toBe(true);
    expect(isWorkHours(at("03:00"), night)).toBe(true);
    expect(isWorkHours(at("12:00"), night)).toBe(false);
  });

  it("finds the next start of the work day", () => {
    expect(nextWorkStart(at("01:00"), amsterdam).toISOString()).toBe("2026-11-30T08:00:00.000Z"); // 02:00 local → 09:00 today
    expect(nextWorkStart(at("10:00"), amsterdam).toISOString()).toBe("2026-12-01T08:00:00.000Z"); // 11:00 local → 09:00 tomorrow
    expect(nextWorkStart(at("08:00"), amsterdam).toISOString()).toBe("2026-12-01T08:00:00.000Z"); // exactly 09:00 → tomorrow
  });
});

describe("planDelivery", () => {
  it("Needs you: Slack now, email if still unread after 10 minutes, even at night", () => {
    const now = at("01:00");
    const plan = planDelivery({ event: "agent_question", settings: amsterdam, now, configured: both });
    expect(plan.slackAt).toEqual(now);
    expect(plan.emailAt).toEqual(new Date(now.getTime() + EMAIL_GRACE_MS));
  });

  it("Updates in work hours: Slack batched over 5 minutes, email in the next morning's digest", () => {
    const now = at("10:00");
    const plan = planDelivery({ event: "plan_comment", settings: amsterdam, now, configured: both });
    expect(plan.slackAt).toEqual(new Date(now.getTime() + BATCH_WINDOW_MS));
    expect(plan.emailAt?.toISOString()).toBe("2026-12-01T08:00:00.000Z");
  });

  it("Updates outside work hours wait for the work day", () => {
    const plan = planDelivery({ event: "mention", settings: amsterdam, now: at("02:00"), configured: both });
    expect(plan.slackAt?.toISOString()).toBe("2026-11-30T08:00:00.000Z");
  });

  it("…unless the person turned quiet hours off", () => {
    const now = at("02:00");
    const plan = planDelivery({ event: "mention", settings: { ...amsterdam, quietOutsideWorkHours: false }, now, configured: both });
    expect(plan.slackAt).toEqual(new Date(now.getTime() + BATCH_WINDOW_MS));
  });

  it("FYI is inbox only by default", () => {
    expect(planDelivery({ event: "run_succeeded", settings: amsterdam, now: at("10:00"), configured: both })).toEqual({ emailAt: null, slackAt: null });
  });

  it("respects a person's choices", () => {
    const settings = { ...amsterdam, channels: { agent_question: { email: false }, run_succeeded: { slack: true } } };
    expect(planDelivery({ event: "agent_question", settings, now: at("10:00"), configured: both }).emailAt).toBeNull();
    expect(planDelivery({ event: "run_succeeded", settings, now: at("10:00"), configured: both }).slackAt).not.toBeNull();
  });

  it("never schedules a channel the install hasn't set up", () => {
    expect(planDelivery({ event: "agent_question", settings: amsterdam, now: at("10:00"), configured: { email: false, slack: false } })).toEqual({ emailAt: null, slackAt: null });
  });
});

describe("settings", () => {
  it("reports whether a channel is still the default", () => {
    const s = { ...DEFAULT_SETTINGS, channels: { mention: { email: false } } };
    expect(channelSetting(s, "mention", "email")).toEqual({ on: false, isDefault: false });
    expect(channelSetting(s, "mention", "slack")).toEqual({ on: true, isDefault: true });
    expect(channelSetting(s, "run_succeeded", "email")).toEqual({ on: false, isDefault: true });
  });

  it("stores only real changes", () => {
    expect(compactChannels({ mention: { email: true, slack: false }, run_succeeded: { email: false } })).toEqual({ mention: { slack: false } });
  });
});

describe("mergeIntoOpen", () => {
  const open = (o: Partial<OpenItem> = {}): OpenItem => ({
    event: "plan_comment",
    events: ["plan_comment"],
    tier: "updates",
    count: 1,
    readAt: null,
    snoozedUntil: null,
    emailAt: null,
    emailedAt: null,
    slackAt: null,
    slackedAt: null,
    ...o,
  });
  const now = at("10:00");

  it("five comments in four minutes reach Slack as one message", () => {
    let item = open({ slackAt: new Date(now.getTime() + BATCH_WINDOW_MS) });
    for (let i = 1; i <= 4; i++) {
      const t = new Date(now.getTime() + i * MIN);
      const plan = planDelivery({ event: "plan_comment", settings: amsterdam, now: t, configured: both });
      item = { ...item, ...mergeIntoOpen(item, { event: "plan_comment", plan, now: t }) };
    }
    expect(item.count).toBe(5);
    expect(item.slackAt).toEqual(new Date(now.getTime() + BATCH_WINDOW_MS));
    expect(item.events).toHaveLength(5);
    expect(itemHeadline("plan_comment", item.events, "Sam commented")).toBe("5 new comments");
  });

  it("restarts the count once read", () => {
    const plan = planDelivery({ event: "plan_comment", settings: amsterdam, now, configured: both });
    const m = mergeIntoOpen(open({ count: 3, readAt: at("09:00") }), { event: "plan_comment", plan, now });
    expect(m.count).toBe(1);
    expect(m.readAt).toBeNull();
  });

  it("a mention and a question together: one item with the more urgent reason, sent now", () => {
    const plan = planDelivery({ event: "agent_question", settings: amsterdam, now, configured: both });
    const m = mergeIntoOpen(open({ event: "mention", slackedAt: new Date(now.getTime() - MIN), slackAt: new Date(now.getTime() - MIN) }), { event: "agent_question", plan, now });
    expect(m.event).toBe("agent_question");
    expect(m.tier).toBe("needs_you");
    expect(m.takeBody).toBe(true);
    expect(m.slackAt).toEqual(now);
    expect(m.slackedAt).toBeNull();
  });

  it("a less urgent event keeps the urgent reason and doesn't resend inside the batch window", () => {
    const sent = new Date(now.getTime() - MIN);
    const plan = planDelivery({ event: "plan_comment", settings: amsterdam, now, configured: both });
    const m = mergeIntoOpen(open({ event: "agent_question", tier: "needs_you", slackedAt: sent, slackAt: sent }), { event: "plan_comment", plan, now });
    expect(m.event).toBe("agent_question");
    expect(m.takeBody).toBe(false);
    expect(m.slackAt!.getTime()).toBeGreaterThanOrEqual(sent.getTime() + BATCH_WINDOW_MS);
  });

  it("an item you read starts over: a late FYI doesn't send its stale Needs you email", () => {
    // run_blocked at 15:00; Slack sent; email due 15:10; opened from Slack at 15:02, not marked done.
    const item = open({
      event: "run_blocked",
      events: ["run_blocked"],
      tier: "needs_you",
      readAt: at("15:02"),
      slackAt: at("15:00"),
      slackedAt: at("15:00"),
      emailAt: at("15:10"),
    });
    // At 02:00 (local 03:00) the next run on the session succeeds: FYI, email off by default.
    const later = new Date("2026-12-01T02:00:00Z");
    const plan = planDelivery({ event: "run_succeeded", settings: amsterdam, now: later, configured: both });
    const m = mergeIntoOpen(item, { event: "run_succeeded", plan, now: later });
    expect(m).toMatchObject({ event: "run_succeeded", events: ["run_succeeded"], tier: "fyi", count: 1, emailAt: null, slackAt: null, takeBody: true });
  });

  it("records every merged event, so an answered question can be found under a later one", () => {
    const plan = planDelivery({ event: "run_blocked", settings: amsterdam, now, configured: both });
    const m = mergeIntoOpen(open({ event: "agent_question", events: ["agent_question"], tier: "needs_you" }), { event: "run_blocked", plan, now });
    expect(m.event).toBe("run_blocked");
    expect(m.events).toEqual(["agent_question", "run_blocked"]);
  });

  it("a Needs you event wakes a snoozed item", () => {
    const plan = planDelivery({ event: "run_blocked", settings: amsterdam, now, configured: both });
    expect(mergeIntoOpen(open({ snoozedUntil: at("20:00") }), { event: "run_blocked", plan, now }).snoozedUntil).toBeNull();
  });
});


describe("itemHeadline", () => {
  it("shows the latest event in words when there is one of it", () => {
    expect(itemHeadline("run_blocked", ["run_blocked"], "Run failed")).toBe("Run failed");
  });

  it("counts each kind on its own, the item's own event first", () => {
    const events = ["run_blocked", "plan_comment", "plan_comment", "plan_comment", "plan_comment"];
    expect(itemHeadline("run_blocked", events, "Run failed")).toBe("Run failed · 4 new comments");
    expect(itemHeadline("agent_question", ["agent_question", "plan_comment"], "The agent asked you a question")).toBe("The agent asked you a question · 1 new comment");
    expect(itemHeadline("run_blocked", ["run_blocked", "run_blocked", "mention"], "Run failed")).toBe("2 runs need you · 1 mention");
  });

  it("copes with rows from before events were recorded", () => {
    expect(itemHeadline("mention", [], "Ana mentioned you")).toBe("Ana mentioned you");
  });
});

describe("afterResolve", () => {
  const ctx = { settings: DEFAULT_SETTINGS, now: at("03:02"), configured: both };
  const question = {
    event: "agent_question" as const,
    events: ["agent_question", "plan_comment"],
    texts: {
      agent_question: { latest: "The agent asked you a question", body: "Per user or per key?", href: "/s" },
      plan_comment: { latest: "Ben commented on Version 2", body: "Batch these?", href: "/s?thread=1" },
    },
    latest: "The agent asked you a question",
    body: "Per user or per key?",
    href: "/s",
    emailedAt: null,
    slackedAt: at("03:00"),
  };

  it("an answered question leaves only the comment: its words, its count, and a comment's timing", () => {
    // 03:00 question (email due 03:10), 03:01 Ben comments, 03:02 Ana answers. Work hours 09:00-18:00 UTC.
    const patch = afterResolve(question, ["agent_question"], ctx);
    expect(patch).toEqual({
      done: false,
      event: "plan_comment",
      events: ["plan_comment"],
      tier: "updates",
      count: 1,
      latest: "Ben commented on Version 2",
      body: "Batch these?",
      href: "/s?thread=1",
      // The 09:00 digest, not 03:10; Slack already went out for this item and stays sent.
      emailAt: new Date("2026-11-30T09:00:00Z"),
      slackAt: null,
    });
    expect(itemHeadline((patch as { event: "plan_comment" }).event, ["plan_comment"], "Ben commented on Version 2")).toBe("Ben commented on Version 2");
  });

  it("nothing left: done", () => {
    expect(afterResolve({ ...question, events: ["agent_question", "agent_question"] }, ["agent_question"], ctx)).toEqual({ done: true });
  });

  it("keeps the item's words when its own event is not the one resolved", () => {
    const blocked = { ...question, event: "run_blocked" as const, events: ["agent_question", "run_blocked"], latest: "Run failed", body: "CI red", texts: {} };
    expect(afterResolve(blocked, ["agent_question"], ctx)).toMatchObject({ event: "run_blocked", latest: "Run failed", body: "CI red", count: 1, tier: "needs_you" });
  });
});
