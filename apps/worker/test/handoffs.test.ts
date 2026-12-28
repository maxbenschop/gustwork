import type { Forge } from "@gustwork/core";
import { messages, organizations, planVersions, plans, runs, sessions, users, workspaces } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { handoffs, shortPathNote } from "../src/handoffs";
import { testDb } from "./db";

/* Work a finished run starts on its own, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const SHORT = { branch: "gustwork/fix-typo-a1b2c3", branchPrefix: "gustwork/", environmentId: null };

let workspaceId: string;
let sessionId: string;
let ana: string;
beforeEach(async () => {
  await db.reset();
  await db.delete(users);
  const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
  ana = (await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.com" }).returning())[0]!.id;
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", requiredApprovals: 0 }).returning())[0]!.id;
  sessionId = (await db.insert(sessions).values({ workspaceId, title: "Fix the typo", createdBy: ana }).returning())[0]!.id;
});

function make(opts: { enqueue?: (id: string) => Promise<void>; base?: string } = {}) {
  const enqueued: string[] = [];
  const errors: unknown[][] = [];
  const h = handoffs({
    db,
    hostOf: () => "github",
    enqueueRun: opts.enqueue ?? (async (id) => void enqueued.push(id)),
    notifications: { configuredBaseUrl: async () => opts.base },
    log: { warn: () => {}, error: (...a: unknown[]) => void errors.push(a) },
  });
  return { h, enqueued, errors };
}

/** A finished short-path plan run that wrote version 1 of a plan. */
async function shortPlanRun() {
  const [run] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: "plan", inputs: { question: "Fix the typo", shortPath: SHORT }, model: "m", harness: "auto", status: "succeeded", createdBy: ana })
    .returning();
  const [p] = await db.insert(plans).values({ sessionId, title: "Fix the typo" }).returning();
  const [v] = await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Fix the typo\n\n- Files: a.ts", createdBy: ana }).returning();
  await db.insert(messages).values({ sessionId, role: "assistant", kind: "plan", content: "Fix the typo", runId: run!.id, planVersionId: v!.id });
  return run!;
}
const implementRuns = () => db.select().from(runs).where(and(eq(runs.workspaceId, workspaceId), eq(runs.blueprint, "implement-plan")));

describe("shortPathNote", () => {
  const run = (inputs: Record<string, unknown> = {}) => ({ inputs });
  it("says it was handed off", () => {
    expect(shortPathNote(run(), "handed_off")).toEqual({ handedOff: true });
  });
  it("says why it wasn't handed off", () => {
    expect(shortPathNote(run(), { skipped: "plans here need 1 approval" })).toEqual({ note: "Not handed off: plans here need 1 approval" });
  });
  it("leaves the usual comment when someone handed it off from the session first", () => {
    expect(shortPathNote(run(), { skipped: "already handed off" })).toBeUndefined();
  });
  it("says why a `/gustwork fix` request wasn't put on the short path at all", () => {
    expect(shortPathNote(run({ notShortPath: "it touches 40 files" }), null)).toEqual({ note: "Not on the short path: it touches 40 files" });
    expect(shortPathNote(run({ notShortPath: 3 }), null)).toBeUndefined();
    expect(shortPathNote(run(), null)).toBeUndefined();
  });
});

describe("shortPlanSource", () => {
  it("links the session when the install has a configured address", async () => {
    const run = await shortPlanRun();
    const text = await make({ base: "https://gustwork.acme.com" }).h.shortPlanSource(run);
    expect(text).toBe(`[a short plan](https://gustwork.acme.com/w/${workspaceId}/s/${sessionId}), on the short path for small changes: the workspace's plans need no approval, so it was not reviewed before this pull request`);
  });
  it("names it without a link otherwise", async () => {
    const run = await shortPlanRun();
    expect(await make().h.shortPlanSource(run)).toMatch(/^a short plan, on the short path/);
  });
});

describe("continueChange", () => {
  it("does nothing for a run that isn't part of a change across repositories", async () => {
    const [run] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-stack", inputs: {}, model: "m", harness: "auto", status: "succeeded" }).returning();
    const forge = { postReview: async () => { throw new Error("must not be called"); }, kind: "github" } as unknown as Forge;
    const { h, enqueued, errors } = make({ enqueue: async () => { throw new Error("must not be called"); } });
    await h.continueChange(run!, forge);
    expect(enqueued).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("shortPathHandOff", () => {
  it("hands off and queues the new run", async () => {
    const { h, enqueued } = make();
    expect(await h.shortPathHandOff(await shortPlanRun())).toBe("handed_off");
    const [next] = await implementRuns();
    expect(enqueued).toEqual([next!.id]);
  });

  it("is null when there is nothing to hand off", async () => {
    const [run] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "plan", inputs: {}, model: "m", harness: "auto", status: "succeeded" }).returning();
    expect(await make().h.shortPathHandOff(run!)).toBeNull();
  });

  it("fails the hand-off run when it can't be queued, and says why in the session", async () => {
    const { h, errors } = make({ enqueue: async () => { throw new Error("queue is down"); } });
    expect(await h.shortPathHandOff(await shortPlanRun())).toBeNull();
    const [next] = await implementRuns();
    expect(next).toMatchObject({ status: "failed", error: "Could not queue the run: queue is down" });
    expect(next!.finishedAt).toBeInstanceOf(Date);
    const said = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.runId, next!.id), eq(messages.role, "assistant")));
    expect(said.map((m) => m.content)).toContain("Run failed: Could not queue the run: queue is down");
    expect(String(errors[0]?.[0])).toContain("could not queue the hand-off run");
  });
});
