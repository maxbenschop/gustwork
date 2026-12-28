/** HALL-64: the monthly Insights digest to owners and admins. */
import type { NotificationChannel, NotificationRecipient, OutgoingNotification } from "@gustwork/core";
import { organizations, pullRequests, runs, users, workspaces, type Db } from "@gustwork/db";
import { beforeAll, describe, expect, it } from "vitest";
import { sendInsightsDigest } from "../src/insights-digest";
import { testDb } from "./db";

const at = (s: string) => new Date(`${s}Z`);
const now = at("2026-12-01T07:00:00");

class Outbox implements NotificationChannel {
  readonly name = "email" as const;
  sent: { to: NotificationRecipient; items: OutgoingNotification[] }[] = [];
  async send(to: NotificationRecipient, items: OutgoingNotification[]) {
    this.sent.push({ to, items });
  }
}

describe("sendInsightsDigest", () => {
  let db: Db;

  beforeAll(async () => {
    db = await testDb();
    const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    const organizationId = org!.id;
    await db.insert(users).values([
      { organizationId, name: "Olga", email: "olga@example.com", role: "owner" },
      { organizationId, name: "Ada", email: "ada@example.com", role: "admin" },
      { organizationId, name: "Max", email: "max@example.com", role: "member" },
      { organizationId, name: "Gone", email: "gone@example.com", role: "admin", status: "removed" },
    ]);
    const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
    const [run] = await db.insert(runs).values({ workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdAt: at("2026-11-10T09:00:00") }).returning();
    await db.insert(pullRequests).values({
      runId: run!.id,
      workspaceId: ws!.id,
      repo: "acme/api",
      number: 1,
      url: "u",
      title: "T",
      base: "main",
      head: "h",
      createdAt: at("2026-11-10T10:00:00"),
      mergedAt: at("2026-11-11T10:00:00"),
      closedAt: at("2026-11-11T10:00:00"),
      state: "merged",
    });
  }, 60_000);

  it("emails last month's figures to active owners and admins", async () => {
    const email = new Outbox();
    expect(await sendInsightsDigest(db, { email, baseUrl: "https://gustwork.acme.dev/", now })).toBe(2);
    expect(email.sent.map((s) => s.to.email).sort()).toEqual(["ada@example.com", "olga@example.com"]);
    const [item] = email.sent[0]!.items;
    expect(item).toMatchObject({ reason: "Insights", title: "Agent work in November 2026", url: "https://gustwork.acme.dev/admin/insights?period=2026-11" });
    expect(item!.headline).toBe("1 PR merged, 100% merge rate, 0 active people.");
    expect(item!.body).toContain("Runs handed off: 1 (+1 on the month before)");
  });

  it("sends nothing for a month without agent work, or without email", async () => {
    const email = new Outbox();
    expect(await sendInsightsDigest(db, { email, baseUrl: "https://x", now: at("2027-02-01T07:00:00") })).toBe(0);
    expect(email.sent).toHaveLength(0);
    expect(await sendInsightsDigest(db, { email: undefined, baseUrl: "https://x", now })).toBe(0);
  });
});
