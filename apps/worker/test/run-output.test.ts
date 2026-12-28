import { comments, messages, organizations, planVersions, plans, runs, sessions, stackItems, users, workspaces } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Notifications } from "../src/notifications";
import { lineDiff, runOutput } from "../src/run-output";
import { testDb } from "./db";

/* What a run's events leave behind, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
let ana: string;
let ben: string;
beforeEach(async () => {
  await db.reset();
  await db.delete(users);
  const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
  const people = await db
    .insert(users)
    .values([
      { organizationId: org!.id, name: "Ana", email: "ana@acme.com" },
      { organizationId: org!.id, name: "Ben", email: "ben@acme.com" },
    ])
    .returning();
  [ana, ben] = [people[0]!.id, people[1]!.id];
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning())[0]!.id;
  sessionId = (await db.insert(sessions).values({ workspaceId, title: "Plans", createdBy: ana }).returning())[0]!.id;
});

type NotifyCall = Parameters<Notifications["notifyRun"]>;
function make() {
  const notified: NotifyCall[] = [];
  const out = runOutput({ db, notifyRun: async (...a: NotifyCall) => void notified.push(a), redact: async (t) => t.replaceAll("CUST-1", "[redacted]") });
  return { out, notified };
}
async function run(inputs: Record<string, unknown> = {}, values: Partial<typeof runs.$inferInsert> = {}) {
  const [r] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "plan", inputs, model: "m", harness: "auto", createdBy: ana, ...values }).returning();
  return r!;
}
const sessionMessages = () => db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.createdAt));

describe("lineDiff", () => {
  it("counts lines added and removed, as a multiset", () => {
    expect(lineDiff("a\nb\nc", "a\nc\nd\ne")).toEqual({ added: 2, removed: 1 });
    expect(lineDiff("x\nx", "x")).toEqual({ added: 0, removed: 1 });
    expect(lineDiff("same", "same")).toEqual({ added: 0, removed: 0 });
  });
  it("counts every line of a first version as added", () => {
    expect(lineDiff("", "# Plan\n\nstep")).toEqual({ added: 3, removed: 0 });
  });
});

describe("save", () => {
  it("saves a chat answer as a redacted message, and returns no plan title", async () => {
    const r = await run();
    expect(await make().out.save(r, { type: "output", kind: "message", content: "The account is CUST-1." })).toBeUndefined();
    const [m] = await sessionMessages();
    expect(m).toMatchObject({ role: "assistant", kind: "text", content: "The account is [redacted].", runId: r.id });
  });

  it("saves nothing for a run without a session", async () => {
    const r = await run({}, { sessionId: null });
    expect(await make().out.save(r, { type: "output", kind: "plan", content: "# Plan" })).toBeUndefined();
    expect(await db.select().from(plans)).toEqual([]);
  });

  it("starts a plan at version 1, titled by its first heading", async () => {
    const r = await run();
    const { out, notified } = make();
    expect(await out.save(r, { type: "output", kind: "plan", content: "Intro\n#  Speed up search \n\n- step" })).toBe("Speed up search");
    const [p] = await db.select().from(plans);
    expect(p).toMatchObject({ sessionId, title: "Speed up search" });
    const [v] = await db.select().from(planVersions);
    expect(v).toMatchObject({ planId: p!.id, version: 1, createdBy: ana });
    const [m] = await sessionMessages();
    expect(m).toMatchObject({ kind: "plan", content: "Speed up search", planVersionId: v!.id, meta: { added: 4, removed: 0 } });
    // A new plan has no commenters to tell.
    expect(notified).toEqual([]);
    expect(await out.save(await run(), { type: "output", kind: "plan", content: "no heading" })).toBe("Untitled plan");
  });

  it("adds the next version of an existing plan and tells the people who commented on it", async () => {
    const { out, notified } = make();
    await out.save(await run(), { type: "output", kind: "plan", content: "# Plan\n\none" });
    const [p] = await db.select().from(plans);
    const [v1] = await db.select().from(planVersions);
    await db.insert(comments).values({ planVersionId: v1!.id, quote: "one", body: "Why?", authorId: ben });
    const revise = await run({ planId: p!.id });
    expect(await out.save(revise, { type: "output", kind: "plan", content: "# Plan\n\ntwo" })).toBe("Plan");
    const versions = await db.select().from(planVersions).where(eq(planVersions.planId, p!.id)).orderBy(asc(planVersions.version));
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(await db.select().from(plans)).toHaveLength(1);
    const last = (await sessionMessages()).at(-1)!;
    expect(last).toMatchObject({ kind: "plan", planVersionId: versions[1]!.id, meta: { added: 1, removed: 1 } });
    expect(notified).toHaveLength(1);
    expect(notified[0]![0].id).toBe(revise.id);
    expect(notified[0]![1]).toEqual({ event: "plan_version", to: [ben], actorId: ana, latest: 'Version 2 of "Plan" is ready' });
  });
});

describe("saveStackItem", () => {
  it("inserts one row per position and replaces it whole on every change", async () => {
    const r = await run({}, { blueprint: "implement-stack" });
    const { out } = make();
    await out.saveStackItem(r.id, { type: "stack.item", position: 1, total: 2, number: 1, title: "One", branch: "b/pr-1", state: "implementing", detail: "Writing", checks: { passed: 1, total: 3 } });
    await out.saveStackItem(r.id, { type: "stack.item", position: 2, total: 2, number: 2, title: "Two", branch: "b/pr-2", state: "waiting" });
    await out.saveStackItem(r.id, { type: "stack.item", position: 1, total: 2, number: 1, title: "One", branch: "b/pr-1", state: "in_review", pr: { number: 7, url: "https://github.com/acme/gustwork/pull/7" }, lines: { added: 10, removed: 2 } });
    const rows = await db.select().from(stackItems).where(eq(stackItems.runId, r.id)).orderBy(asc(stackItems.position));
    expect(rows).toHaveLength(2);
    // Replaced whole: what the newer event leaves out is cleared.
    expect(rows[0]).toMatchObject({ state: "in_review", detail: null, prNumber: 7, prUrl: "https://github.com/acme/gustwork/pull/7", checksPassed: null, checksTotal: null, added: 10, removed: 2 });
    expect(rows[1]).toMatchObject({ state: "waiting", title: "Two" });
  });
});
