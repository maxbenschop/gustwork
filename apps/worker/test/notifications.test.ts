import { notifications as inbox, organizations, runs, sessions, users, workspaces, type Db } from "@gustwork/db";
import type { SlackClient } from "@gustwork/slack";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { notifications, RUN_NAMES } from "../src/notifications";
import { testDb } from "./db";

/* Inbox items for run events and the links in them, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
let workspaceId: string;
let ana: string;
let ben: string;
beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  // Scoped as the worker's connection is, so CURRENT_ORGANIZATION names this organization.
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
});
beforeEach(async () => {
  await db.reset();
  await db.delete(users);
  await db.update(organizations).set({ baseUrl: null });
  // Admins see a workspace that no team owns, so they may be notified about it.
  const people = await db
    .insert(users)
    .values([
      { organizationId, name: "Ana", email: "ana@acme.com", role: "admin" },
      { organizationId, name: "Ben", email: "ben@acme.com", role: "admin" },
    ])
    .returning();
  [ana, ben] = [people[0]!.id, people[1]!.id];
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning();
  workspaceId = ws!.id;
});

const quiet = { error: () => {} };
const make = (env: Record<string, string | undefined> = {}, slack: SlackClient | null = null, on: Db = db, log = quiet) =>
  notifications({ db: on, blueprints: new Map(), slack, env, log });

async function run(values: Partial<typeof runs.$inferInsert> = {}) {
  const [r] = await db
    .insert(runs)
    .values({ workspaceId, blueprint: "review-pr", inputs: {}, model: "m", harness: "auto", createdBy: ana, ...values })
    .returning();
  return r!;
}
const itemsOf = (userId: string) => db.select().from(inbox).where(eq(inbox.userId, userId));

describe("notifyRun", () => {
  it("titles a run without a session by its blueprint and PR number and links the run page", async () => {
    const r = await run({ inputs: { prNumber: 42 } });
    await make().notifyRun(r, { event: "run_succeeded", latest: "It failed" });
    const [item] = await itemsOf(ana);
    expect(item).toMatchObject({ title: `${RUN_NAMES["review-pr"]} #42`, href: `/runs/${r.id}`, latest: "It failed", runId: r.id, sessionId: null });
  });

  it("falls back to the blueprint's own name when RUN_NAMES doesn't know it", async () => {
    const r = await run({ blueprint: "custom-thing" });
    await make().notifyRun(r, { event: "run_succeeded", latest: "x" });
    expect((await itemsOf(ana))[0]?.title).toBe("custom-thing");
  });

  it("uses the session's title and link, and sends to `to` without the actor", async () => {
    const [s] = await db.insert(sessions).values({ workspaceId, title: "Retry webhooks", createdBy: ana }).returning();
    const r = await run({ sessionId: s!.id, blueprint: "plan" });
    await make().notifyRun(r, { event: "plan_version", latest: "v2", to: [ana, ben], actorId: ana });
    expect(await itemsOf(ana)).toEqual([]);
    const [item] = await itemsOf(ben);
    expect(item).toMatchObject({ title: "Retry webhooks", href: `/w/${workspaceId}/s/${s!.id}`, actorId: ana });
  });

  it("as part of a transaction, a problem with it is logged and undoes nothing else (gustwork#456)", async () => {
    const r = await run();
    const errors: unknown[][] = [];
    await db.transaction(async (tx) => {
      await tx.update(runs).set({ status: "failed" }).where(eq(runs.id, r.id));
      expect(await make({}, null, db, { error: (...a: unknown[]) => void errors.push(a) }).recordRun(tx, r, { event: "run_blocked", latest: "x", to: ["not a person's id"] })).toEqual([]);
    });
    expect(errors).toHaveLength(1);
    expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, r.id)))[0]).toEqual({ status: "failed" });
  });

  it("never throws: a database error is logged", async () => {
    const errors: unknown[][] = [];
    const broken = { select: () => { throw new Error("db down"); } } as unknown as Db;
    const r = await run({ sessionId: null });
    await expect(make({}, null, broken, { error: (...a: unknown[]) => void errors.push(a) }).notifyRun(r, { event: "run_succeeded", latest: "x" })).resolves.toBeUndefined();
    expect(errors[0]?.[0]).toBe("[notify]");
  });
});

describe("configuredBaseUrl", () => {
  it("is the organization's base URL when it has one, without a trailing slash", async () => {
    await db.update(organizations).set({ baseUrl: "https://gustwork.acme.com/" }).where(eq(organizations.id, organizationId));
    expect(await make().configuredBaseUrl()).toBe("https://gustwork.acme.com");
    expect(await make().baseUrl()).toBe("https://gustwork.acme.com");
  });

  it("is undefined with neither a base URL nor GUSTWORK_URL, so links never point at localhost", async () => {
    const before = process.env.GUSTWORK_URL;
    delete process.env.GUSTWORK_URL;
    try {
      expect(await make({}).configuredBaseUrl()).toBeUndefined();
      expect(await make({}).baseUrl()).toBe("http://localhost:3000");
    } finally {
      if (before !== undefined) process.env.GUSTWORK_URL = before;
    }
  });

  it("is the injected GUSTWORK_URL when the organization has no base URL of its own, whatever process.env says", async () => {
    const before = process.env.GUSTWORK_URL;
    delete process.env.GUSTWORK_URL;
    try {
      const n = make({ GUSTWORK_URL: "https://gustwork.example.com" });
      expect(await n.configuredBaseUrl()).toBe("https://gustwork.example.com");
      expect(await n.baseUrl()).toBe("https://gustwork.example.com");
    } finally {
      if (before !== undefined) process.env.GUSTWORK_URL = before;
    }
  });
});

describe("notifySlack", () => {
  it("does nothing without a Slack client or a session", async () => {
    const broken = { select: () => { throw new Error("must not be called"); } } as unknown as Db;
    await make({}, null, broken).notifySlack({ sessionId: "s" });
    await make({}, {} as SlackClient, broken).notifySlack({ sessionId: null });
  });

  it("never throws: a failure to update the threads is logged", async () => {
    const errors: unknown[][] = [];
    const broken = { select: () => { throw new Error("db down"); } } as unknown as Db;
    await expect(make({}, {} as SlackClient, broken, { error: (...a: unknown[]) => void errors.push(a) }).notifySlack({ sessionId: "s-1" })).resolves.toBeUndefined();
    expect(String(errors[0]?.[0])).toContain("could not update the threads of session s-1");
  });
});
