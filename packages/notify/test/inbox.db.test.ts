/**
 * Inbox recording and delivery against a real Postgres. Skipped unless
 * GUSTWORK_TEST_DATABASE_URL points at a scratch database with the schema migrated:
 *   DATABASE_URL=<url> pnpm db:migrate && GUSTWORK_TEST_DATABASE_URL=<url> pnpm --filter @gustwork/notify test
 */
import type { NotificationChannel, NotificationRecipient, OutgoingNotification } from "@gustwork/core";
import { createDb, deliveryStatus, notifications, organizations, runs, sessions, teamMembers, teams, users, workspaces, type Db } from "@gustwork/db";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliverDue } from "../src/deliver";
import { notify, resolveNotifications } from "../src/inbox";

const url = process.env.GUSTWORK_TEST_DATABASE_URL;
const MIN = 60_000;

class Recorder implements NotificationChannel {
  sent: { to: NotificationRecipient; items: OutgoingNotification[] }[] = [];
  fail: Error | null = null;
  constructor(readonly name: "email" | "slack") {}
  async send(to: NotificationRecipient, items: OutgoingNotification[]) {
    if (this.fail) throw this.fail;
    this.sent.push({ to, items });
  }
}

describe.skipIf(!url)("inbox (Postgres)", () => {
  let db: Db;
  const ids = { user: "", other: "", outsider: "", ws: "", session: "", run: "", org: "" };
  const both = { email: true, slack: true };

  beforeAll(async () => {
    db = createDb(url);
    const [org] = await db.insert(organizations).values({ name: "Test" }).returning();
    const [ana] = await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: `ana-${Date.now()}@test.dev` }).returning();
    const [ben] = await db.insert(users).values({ organizationId: org!.id, name: "Ben", email: `ben-${Date.now()}@test.dev` }).returning();
    const [lee] = await db.insert(users).values({ organizationId: org!.id, name: "Lee", email: `lee-${Date.now()}@test.dev` }).returning();
    // Ana and Ben are in the team that owns the workspace; Lee, a member of no team, can't open it.
    const [team] = await db.insert(teams).values({ organizationId: org!.id, name: `Payments ${Date.now()}` }).returning();
    await db.insert(teamMembers).values([
      { teamId: team!.id, userId: ana!.id },
      { teamId: team!.id, userId: ben!.id },
    ]);
    const [ws] = await db.insert(workspaces).values({ name: "acme/api", repo: "acme/api", teamId: team!.id }).returning();
    const [s] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Add rate limiting" }).returning();
    const [run] = await db.insert(runs).values({ workspaceId: ws!.id, sessionId: s!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdBy: ana!.id }).returning();
    Object.assign(ids, { org: org!.id, user: ana!.id, other: ben!.id, outsider: lee!.id, ws: ws!.id, session: s!.id, run: run!.id });
  });

  afterAll(async () => {
    await db.delete(workspaces).where(eq(workspaces.id, ids.ws));
    await db.delete(organizations).where(eq(organizations.id, ids.org));
    await db.delete(deliveryStatus);
  });

  const base = () => ({ workspaceId: ids.ws, sessionId: ids.session, runId: ids.run, title: "Add rate limiting", href: `/w/${ids.ws}/s/${ids.session}` });

  it("an agent question reaches Slack at once; email waits 10 minutes and is cancelled once answered", async () => {
    const now = new Date();
    const slack = new Recorder("slack");
    const email = new Recorder("email");
    const due = await notify(db, { ...base(), event: "agent_question", to: [ids.user, ids.user, null], latest: "The agent asked you a question", body: "Per user or per key?", now }, both);
    expect(due).toHaveLength(1);

    await deliverDue(db, { slack, email }, { baseUrl: "https://h.test", now, ids: due });
    expect(slack.sent).toHaveLength(1);
    expect(slack.sent[0]!.items[0]).toMatchObject({ reason: "Needs you", body: "Per user or per key?", url: `https://h.test/inbox/${due[0]}` });
    expect(email.sent).toHaveLength(0);

    // A second sweep doesn't resend.
    await deliverDue(db, { slack, email }, { baseUrl: "https://h.test", now: new Date(now.getTime() + MIN) });
    expect(slack.sent).toHaveLength(1);

    await resolveNotifications(db, { sessionId: ids.session, events: ["agent_question"] });
    await deliverDue(db, { slack, email }, { baseUrl: "https://h.test", now: new Date(now.getTime() + 11 * MIN) });
    expect(email.sent).toHaveLength(0);
  });

  it("events on one session share a row; the person who acted isn't told", async () => {
    const now = new Date();
    await notify(db, { ...base(), event: "plan_comment", to: [ids.user], actorId: ids.other, latest: "Ben commented", now }, both);
    await notify(db, { ...base(), event: "plan_comment", to: [ids.user, ids.other], actorId: ids.other, latest: "Ben commented again", now: new Date(now.getTime() + MIN) }, both);
    const rows = await db.select().from(notifications).where(eq(notifications.sessionId, ids.session));
    const open = rows.filter((r) => !r.doneAt);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ userId: ids.user, count: 2, latest: "Ben commented again", tier: "updates" });
  });

  it("never records an item for someone who can't open the workspace", async () => {
    const due = await notify(db, { ...base(), event: "agent_question", to: [ids.outsider], latest: "q", now: new Date() }, both);
    expect(due).toEqual([]);
    expect(await db.select().from(notifications).where(eq(notifications.userId, ids.outsider))).toEqual([]);
  });

  it("answering finds a question even after a later Needs you event took over the row", async () => {
    const now = new Date();
    const session = (await db.insert(sessions).values({ workspaceId: ids.ws, title: "Second session" }).returning())[0]!;
    const b = { ...base(), sessionId: session.id, href: "/x" };
    await notify(db, { ...b, event: "agent_question", to: [ids.other], latest: "The agent asked you a question", now }, both);
    await notify(db, { ...b, event: "run_blocked", to: [ids.other], latest: "Run failed", now: new Date(now.getTime() + MIN) }, both);
    await resolveNotifications(db, { sessionId: session.id, events: ["agent_question"] });
    const [row] = await db.select().from(notifications).where(eq(notifications.sessionId, session.id));
    // Still open for the failed run, without the answered question.
    expect(row).toMatchObject({ event: "run_blocked", events: ["run_blocked"], doneAt: null });
    await resolveNotifications(db, { sessionId: session.id, events: ["run_blocked"] });
    const [done] = await db.select().from(notifications).where(eq(notifications.sessionId, session.id));
    expect(done!.doneAt).not.toBeNull();
  });

  it("answering a question that a comment joined: no question email; the comment waits for the morning digest", async () => {
    // Default settings: work hours 09:00-18:00 UTC, quiet outside them.
    const day = "2030-01-15";
    const t = (hhmm: string) => new Date(`${day}T${hhmm}:00Z`);
    const session = (await db.insert(sessions).values({ workspaceId: ids.ws, title: "Night session" }).returning())[0]!;
    const b = { ...base(), sessionId: session.id, href: `/w/${ids.ws}/s/${session.id}` };
    const email = new Recorder("email");
    const slack = new Recorder("slack");
    await notify(db, { ...b, event: "agent_question", to: [ids.user], latest: "The agent asked you a question", body: "Per user or per key?", now: t("03:00") }, both);
    const [{ id }] = (await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.sessionId, session.id))) as [{ id: string }];
    // Only this item: other tests' rows are due at these (future) times too.
    const opts = (hhmm: string) => ({ baseUrl: "https://h.test", now: t(hhmm), ids: [id] });
    await deliverDue(db, { email, slack }, opts("03:00"));
    expect(slack.sent).toHaveLength(1);
    await notify(db, { ...b, event: "plan_comment", to: [ids.user], actorId: ids.other, latest: "Ben commented on Version 2", body: "Batch these?", href: "/c", now: t("03:01") }, both);
    await resolveNotifications(db, { sessionId: session.id, events: ["agent_question"], now: t("03:02") }, both);

    const [row] = await db.select().from(notifications).where(eq(notifications.sessionId, session.id));
    expect(row).toMatchObject({ event: "plan_comment", events: ["plan_comment"], tier: "updates", count: 1, latest: "Ben commented on Version 2", body: "Batch these?", href: "/c", doneAt: null });
    expect(row!.emailAt).toEqual(t("09:00"));

    await deliverDue(db, { email, slack }, opts("03:11"));
    expect(email.sent).toHaveLength(0);
    expect(slack.sent).toHaveLength(1);

    await deliverDue(db, { email, slack }, opts("09:00"));
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.items).toEqual([expect.objectContaining({ reason: "Commented", headline: "Ben commented on Version 2", body: "Batch these?" })]);
  });

  it("a failing channel retries later and raises the admin banner", async () => {
    const now = new Date(Date.now() + 2 * 86_400_000);
    const slack = new Recorder("slack");
    slack.fail = new Error("invalid_auth");
    await deliverDue(db, { slack }, { baseUrl: "https://h.test", now });
    const [status] = await db.select().from(deliveryStatus).where(eq(deliveryStatus.channel, "slack"));
    expect(status?.lastError).toBe("invalid_auth");
    const [row] = await db.select().from(notifications).where(and(eq(notifications.userId, ids.user), eq(notifications.sessionId, ids.session), isNull(notifications.doneAt)));
    expect(row!.slackedAt).toBeNull();
    expect(row!.slackAt!.getTime()).toBeGreaterThan(now.getTime());

    slack.fail = null;
    await deliverDue(db, { slack }, { baseUrl: "https://h.test", now: new Date(now.getTime() + 6 * MIN) });
    expect(slack.sent).toHaveLength(1);
    const [healed] = await db.select().from(deliveryStatus).where(eq(deliveryStatus.channel, "slack"));
    expect(healed?.failingSince).toBeNull();
  });
});
