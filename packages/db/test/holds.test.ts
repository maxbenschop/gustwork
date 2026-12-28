/**
 * gustwork#223: retention per business unit and workspace, deleting one session, and legal holds,
 * on PGlite with the real migrations.
 */
import { heldSentence, type RetentionSettings, type ScopeRetention } from "@gustwork/core";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { erasePersonalData, purgeExpiredData } from "../src/data";
import { activeSessionRuns, deleteSessionData, personHold, sessionHold, workspaceHold } from "../src/holds";
import * as s from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const DAY = 86_400_000;
const NOW = new Date("2026-12-03T03:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let db: Db;
beforeEach(async () => {
  db = pgliteSystemDb(await migratedPglite());
});

async function org(retention: RetentionSettings = {}, longer = false) {
  const [o] = await db.insert(s.organizations).values({ name: "Acme", retention, retentionScopesLonger: longer }).returning();
  const [ana] = await db.insert(s.users).values({ organizationId: o!.id, name: "Ana Ruiz", email: "ana@acme.com", role: "owner" }).returning();
  const [sam] = await db.insert(s.users).values({ organizationId: o!.id, name: "Sam Lee", email: "sam@acme.com", role: "member" }).returning();
  return { org: o!, ana: ana!, sam: sam! };
}

async function workspace(orgId: string, name: string, opts: { retention?: ScopeRetention; unitRetention?: ScopeRetention } = {}) {
  let teamId: string | null = null;
  if (opts.unitRetention) {
    const [unit] = await db.insert(s.businessUnits).values({ organizationId: orgId, name: `${name} unit`, retention: opts.unitRetention }).returning();
    const [team] = await db.insert(s.teams).values({ organizationId: orgId, name: `${name} team`, unitId: unit!.id }).returning();
    teamId = team!.id;
  }
  const [ws] = await db.insert(s.workspaces).values({ organizationId: orgId, name, repo: `acme/${name.toLowerCase()}`, teamId, retention: opts.retention ?? null }).returning();
  return ws!;
}

async function session(orgId: string, workspaceId: string, by: string, title: string, at = ago(0)) {
  const [x] = await db.insert(s.sessions).values({ organizationId: orgId, workspaceId, title, createdBy: by, createdAt: at }).returning();
  return x!;
}

async function message(orgId: string, sessionId: string, content: string, at: Date, authorId: string | null = null) {
  await db.insert(s.messages).values({ organizationId: orgId, sessionId, role: "user", content, authorId, createdAt: at });
}

const contents = async () => (await db.select({ c: s.messages.content }).from(s.messages)).map((m) => m.c).sort();
const purges = (orgId: string) => db.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, orgId), eq(s.auditEvents.action, "data.purged")));
const hold = (orgId: string, kind: "workspace" | "session" | "person", targetId: string, targetName: string, reason = "Case 2026-14") =>
  db.insert(s.legalHolds).values({ organizationId: orgId, kind, targetId, targetName, reason, placedByName: "Ana Ruiz" });

describe("retention per business unit and workspace", () => {
  it("a workspace with 7-day message retention loses messages after 7 days while the organization keeps 90", async () => {
    const { org: o, ana } = await org({ messages: 90 });
    const strict = await workspace(o.id, "Payments", { retention: { messages: 7 } });
    const normal = await workspace(o.id, "Web");
    const a = await session(o.id, strict.id, ana.id, "Card data");
    const b = await session(o.id, normal.id, ana.id, "Landing page");
    await message(o.id, a.id, "payments 8 days", ago(8));
    await message(o.id, a.id, "payments 6 days", ago(6));
    await message(o.id, b.id, "web 8 days", ago(8));
    await message(o.id, b.id, "web 91 days", ago(91));

    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({ messages: 2 });
    expect(await contents()).toEqual(["payments 6 days", "web 8 days"]);
    const [event] = await purges(o.id);
    expect(event!.data).toMatchObject({ periods: { messages: [7, 90] } });
  });

  it("applies a business unit's period to its workspaces, and the strictest of the unit's and the workspace's", async () => {
    const { org: o, ana } = await org({ messages: 90 });
    const unitOnly = await workspace(o.id, "Risk", { unitRetention: { messages: 30 } });
    const both = await workspace(o.id, "Fraud", { unitRetention: { messages: 30 }, retention: { messages: 10 } });
    const a = await session(o.id, unitOnly.id, ana.id, "A");
    const b = await session(o.id, both.id, ana.id, "B");
    await message(o.id, a.id, "risk 31", ago(31));
    await message(o.id, a.id, "risk 20", ago(20));
    await message(o.id, b.id, "fraud 20", ago(20));
    await message(o.id, b.id, "fraud 5", ago(5));
    await purgeExpiredData(db, o.id, NOW);
    expect(await contents()).toEqual(["fraud 5", "risk 20"]);
  });

  it("lets a workspace keep data longer only when the organization allows it", async () => {
    const strictOrg = await org({ messages: 30 });
    const ws = await workspace(strictOrg.org.id, "Legal", { retention: { messages: 365 } });
    const x = await session(strictOrg.org.id, ws.id, strictOrg.ana.id, "Contract");
    await message(strictOrg.org.id, x.id, "100 days", ago(100));
    await purgeExpiredData(db, strictOrg.org.id, NOW);
    expect(await contents()).toEqual([]);

    const looseOrg = await org({ messages: 30 }, true);
    const ws2 = await workspace(looseOrg.org.id, "Legal", { retention: { messages: 365 } });
    const y = await session(looseOrg.org.id, ws2.id, looseOrg.ana.id, "Contract");
    await message(looseOrg.org.id, y.id, "100 days", ago(100));
    await message(looseOrg.org.id, y.id, "400 days", ago(400));
    await purgeExpiredData(db, looseOrg.org.id, NOW);
    expect(await contents()).toEqual(["100 days"]);
  });

  it("purges whole sessions with nothing new in them, never one with a run still going", async () => {
    const { org: o, ana } = await org({ sessions: 60 });
    const ws = await workspace(o.id, "API");
    const stale = await session(o.id, ws.id, ana.id, "Stale", ago(100));
    const recentMessage = await session(o.id, ws.id, ana.id, "Talked about last week", ago(100));
    const running = await session(o.id, ws.id, ana.id, "Running", ago(100));
    await message(o.id, stale.id, "old", ago(90));
    await message(o.id, recentMessage.id, "new", ago(7));
    const [plan] = await db.insert(s.plans).values({ organizationId: o.id, sessionId: stale.id, title: "Plan" }).returning();
    await db.insert(s.planVersions).values({ organizationId: o.id, planId: plan!.id, version: 1, content: "# Plan" });
    await db.insert(s.runs).values({ organizationId: o.id, workspaceId: ws.id, sessionId: running.id, blueprint: "implement", model: "m", harness: "claude-code", status: "running", createdAt: ago(100) });

    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({ sessions: 1 });
    expect((await db.select({ t: s.sessions.title }).from(s.sessions)).map((x) => x.t).sort()).toEqual(["Running", "Talked about last week"]);
    expect(await db.select().from(s.plans)).toEqual([]);
  });
});

describe("deleting one session", () => {
  it("removes its messages, plans, comments and runs, and nothing else in the workspace", async () => {
    const { org: o, ana } = await org();
    const ws = await workspace(o.id, "API");
    const doomed = await session(o.id, ws.id, ana.id, "Quoted a secret");
    const kept = await session(o.id, ws.id, ana.id, "Keep me");
    for (const x of [doomed, kept]) {
      await message(o.id, x.id, `${x.title}: hello`, ago(1), ana.id);
      const [plan] = await db.insert(s.plans).values({ organizationId: o.id, sessionId: x.id, title: `${x.title} plan` }).returning();
      const [v] = await db.insert(s.planVersions).values({ organizationId: o.id, planId: plan!.id, version: 1, content: "# Plan" }).returning();
      await db.insert(s.comments).values({ organizationId: o.id, planVersionId: v!.id, quote: "Plan", body: `${x.title}: comment` });
      const [run] = await db.insert(s.runs).values({ organizationId: o.id, workspaceId: ws.id, sessionId: x.id, planVersionId: v!.id, blueprint: "implement", model: "m", harness: "claude-code", status: "succeeded" }).returning();
      await db.insert(s.runEvents).values({ organizationId: o.id, runId: run!.id, event: { type: "log", step: "s", message: `${x.title}: output` } });
      const [call] = await db.insert(s.modelCalls).values({ organizationId: o.id, runId: run!.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1 }).returning();
      await db.insert(s.modelCallBodies).values({ organizationId: o.id, callId: call!.id, request: `${x.title}: request`, response: "{}" });
    }
    // A run of the workspace outside any session is not the session's.
    await db.insert(s.runs).values({ organizationId: o.id, workspaceId: ws.id, blueprint: "review", model: "m", harness: "claude-code", status: "succeeded" });

    expect(await deleteSessionData(db, doomed.id)).toEqual({ messages: 1, plans: 1, runs: 1 });

    expect((await db.select({ t: s.sessions.title }).from(s.sessions)).map((x) => x.t)).toEqual(["Keep me"]);
    expect(await contents()).toEqual(["Keep me: hello"]);
    expect((await db.select({ t: s.plans.title }).from(s.plans)).map((x) => x.t)).toEqual(["Keep me plan"]);
    expect(await db.select().from(s.planVersions)).toHaveLength(1);
    expect((await db.select({ b: s.comments.body }).from(s.comments)).map((x) => x.b)).toEqual(["Keep me: comment"]);
    expect((await db.select({ sessionId: s.runs.sessionId }).from(s.runs)).map((r) => r.sessionId).sort()).toEqual([kept.id, null].sort());
    expect((await db.select({ e: s.runEvents.event }).from(s.runEvents)).map((r) => (r.e as { message: string }).message)).toEqual(["Keep me: output"]);
    expect((await db.select({ r: s.modelCallBodies.request }).from(s.modelCallBodies)).map((b) => b.r)).toEqual(["Keep me: request"]);
    // Call metadata stays for usage and budgets, as when a workspace is deleted.
    expect(await db.select().from(s.modelCalls)).toHaveLength(2);
    expect(await db.select().from(s.workspaces)).toHaveLength(1);
  });

  it("counts the session's active runs", async () => {
    const { org: o, ana } = await org();
    const ws = await workspace(o.id, "API");
    const x = await session(o.id, ws.id, ana.id, "Busy");
    await db.insert(s.runs).values([
      { organizationId: o.id, workspaceId: ws.id, sessionId: x.id, blueprint: "plan", model: "m", harness: "claude-code", status: "queued" },
      { organizationId: o.id, workspaceId: ws.id, sessionId: x.id, blueprint: "plan", model: "m", harness: "claude-code", status: "failed" },
    ]);
    expect(await activeSessionRuns(db, x.id)).toBe(1);
  });
});

describe("legal holds", () => {
  it("a held session survives the purge and a delete attempt, with a sentence saying why", async () => {
    const { org: o, ana } = await org({ messages: 7, sessions: 30 });
    const ws = await workspace(o.id, "API");
    const held = await session(o.id, ws.id, ana.id, "Dispute", ago(100));
    const free = await session(o.id, ws.id, ana.id, "Ordinary", ago(100));
    await message(o.id, held.id, "held message", ago(60));
    await message(o.id, free.id, "free message", ago(60));
    await hold(o.id, "session", held.id, "Dispute");

    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({ sessions: 1 });
    expect((await db.select({ t: s.sessions.title }).from(s.sessions)).map((x) => x.t)).toEqual(["Dispute"]);
    expect(await contents()).toEqual(["held message"]);
    const [event] = await purges(o.id);
    expect(event!.data).toMatchObject({ deleted: { sessions: 1 }, skipped: { sessions: 1, messages: 1 } });
    expect(event!.summary).toBe("Deleted data past its retention: 1 sessions. Kept under legal hold: 1 sessions, 1 messages");

    // What "Delete session" checks before deleting.
    const h = await sessionHold(db, o.id, held.id);
    expect(h).toMatchObject({ kind: "session", targetName: "Dispute" });
    expect(heldSentence("This session", h!, { details: true })).toBe("This session is under the legal hold on the session Dispute (Case 2026-14), so it can't be deleted. An owner can release the hold on Admin → Data.");
    expect(await workspaceHold(db, o.id, ws.id)).toMatchObject({ kind: "session" });
  });

  it("a held workspace keeps everything in it from the purge and from deletes", async () => {
    const { org: o, ana } = await org({ messages: 7 });
    const held = await workspace(o.id, "Held");
    const other = await workspace(o.id, "Other");
    const a = await session(o.id, held.id, ana.id, "A");
    const b = await session(o.id, other.id, ana.id, "B");
    await message(o.id, a.id, "in held", ago(30));
    await message(o.id, b.id, "in other", ago(30));
    await hold(o.id, "workspace", held.id, "Held");
    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({ messages: 1 });
    expect(await contents()).toEqual(["in held"]);
    expect(await sessionHold(db, o.id, a.id)).toMatchObject({ kind: "workspace", targetName: "Held" });
    expect(await workspaceHold(db, o.id, other.id)).toBeNull();
  });

  it("a held person's sessions, runs and messages are kept, and their data can't be erased", async () => {
    const { org: o, ana, sam } = await org({ messages: 7, run_events: 7 });
    const ws = await workspace(o.id, "API");
    const theirs = await session(o.id, ws.id, sam.id, "Sam's");
    const shared = await session(o.id, ws.id, ana.id, "Ana's, Sam replied");
    const other = await session(o.id, ws.id, ana.id, "Ana's alone");
    await message(o.id, theirs.id, "sam's session", ago(30), sam.id);
    await message(o.id, shared.id, "ana asks", ago(30), ana.id);
    await message(o.id, shared.id, "sam answers", ago(30), sam.id);
    await message(o.id, other.id, "ana alone", ago(30), ana.id);
    const [run] = await db.insert(s.runs).values({ organizationId: o.id, workspaceId: ws.id, blueprint: "review", model: "m", harness: "claude-code", status: "succeeded", createdBy: sam.id }).returning();
    await db.insert(s.runEvents).values({ organizationId: o.id, runId: run!.id, event: { type: "pr.opened", number: 1, url: "u" }, createdAt: ago(30) });
    await hold(o.id, "person", sam.id, "Sam Lee", "Employment claim");

    await purgeExpiredData(db, o.id, NOW);
    expect(await contents()).toEqual(["ana asks", "sam answers", "sam's session"]);
    expect(await db.select().from(s.runEvents)).toHaveLength(1);
    expect(await sessionHold(db, o.id, shared.id)).toMatchObject({ kind: "person" });
    expect(await sessionHold(db, o.id, other.id)).toBeNull();
    expect(await personHold(db, o.id, sam.id)).toMatchObject({ reason: "Employment claim" });

    await db.update(s.users).set({ status: "removed" }).where(eq(s.users.id, sam.id));
    await expect(erasePersonalData(db, o.id, sam.id, { content: true })).rejects.toThrow(/legal hold on Sam Lee's work \(Employment claim\), so it can't be erased/);
  });
});
