/**
 * HALL-68: retention purges, erasure requests and personal data export, on PGlite with the real
 * migrations, so the audit log's append-only guard (and its one exception for erasure) applies.
 */
import { auditEvent, type RetentionSettings } from "@gustwork/core";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { ERASED_CONTENT, erasedName, erasePersonalData, exportPersonalData, purgeExpiredData } from "../src/data";
import * as s from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const DAY = 86_400_000;
const NOW = new Date("2026-12-03T03:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

async function failsWith(p: PromiseLike<unknown>, re: RegExp) {
  const err = await Promise.resolve(p).then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, `expected a failure matching ${re}`).not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ""}`).toMatch(re);
}

let db: Db;
beforeEach(async () => {
  db = pgliteSystemDb(await migratedPglite());
});

async function org(retention: RetentionSettings = {}) {
  const [o] = await db.insert(s.organizations).values({ name: "Acme", retention }).returning();
  const [ana] = await db.insert(s.users).values({ organizationId: o!.id, name: "Ana Ruiz", email: "ana@acme.com", role: "owner" }).returning();
  const [ws] = await db.insert(s.workspaces).values({ organizationId: o!.id, name: "API", repo: "acme/api" }).returning();
  const [session] = await db.insert(s.sessions).values({ organizationId: o!.id, workspaceId: ws!.id, title: "Fix login", createdBy: ana!.id }).returning();
  const [run] = await db.insert(s.runs).values({ organizationId: o!.id, workspaceId: ws!.id, sessionId: session!.id, blueprint: "implement", model: "m", harness: "claude-code", createdBy: ana!.id }).returning();
  return { org: o!, ana: ana!, ws: ws!, session: session!, run: run! };
}

const purges = (orgId: string) => db.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, orgId), eq(s.auditEvents.action, "data.purged")));

describe("retention purge", () => {
  it("deletes each kind past its period, keeps the rest, and records what it deleted", async () => {
    const { org: o, session, run, ws } = await org({ messages: 30, run_events: 90, sandbox_logs: 7, doc_pages: 10 });
    await db.insert(s.messages).values([
      { organizationId: o.id, sessionId: session.id, role: "user", content: "old", createdAt: ago(31) },
      { organizationId: o.id, sessionId: session.id, role: "user", content: "new", createdAt: ago(29) },
    ]);
    await db.insert(s.runEvents).values([
      { organizationId: o.id, runId: run.id, event: { type: "log", step: "s", message: "old output" }, createdAt: ago(8) },
      { organizationId: o.id, runId: run.id, event: { type: "log", step: "s", message: "new output" }, createdAt: ago(6) },
      { organizationId: o.id, runId: run.id, event: { type: "pr.opened", number: 1, url: "u" }, createdAt: ago(8) },
      { organizationId: o.id, runId: run.id, event: { type: "pr.opened", number: 0, url: "u" }, createdAt: ago(91) },
    ]);
    const [call] = await db.insert(s.modelCalls).values({ organizationId: o.id, runId: run.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1 }).returning();
    const [call2] = await db.insert(s.modelCalls).values({ organizationId: o.id, runId: run.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1 }).returning();
    await db.insert(s.modelCallBodies).values([
      { organizationId: o.id, callId: call!.id, request: "{}", response: "{}", createdAt: ago(31) },
      { organizationId: o.id, callId: call2!.id, request: "{}", response: "{}", createdAt: ago(1) },
    ]);
    const [source] = await db.insert(s.docSources).values({ organizationId: o.id, workspaceId: ws.id, kind: "github", name: "Docs", config: { repo: "acme/docs", ref: "main", paths: ["docs"] } as never, pageCount: 2 }).returning();
    await db.insert(s.docPages).values([
      { organizationId: o.id, sourceId: source!.id, uri: "a", title: "A", url: "u", content: "a", createdAt: ago(11) },
      { organizationId: o.id, sourceId: source!.id, uri: "b", title: "B", url: "u", content: "b", createdAt: ago(1) },
    ]);
    const [archived] = await db.insert(s.codeRepos).values({ organizationId: o.id, repo: "acme/old", archivedAt: ago(31), commitSha: "abc", fileCount: 1 }).returning();
    const [recent] = await db.insert(s.codeRepos).values({ organizationId: o.id, repo: "acme/newer", archivedAt: ago(2), commitSha: "abc", fileCount: 1 }).returning();
    await db.insert(s.codeFiles).values([
      { organizationId: o.id, repoId: archived!.id, path: "a.ts", size: 1, content: "a" },
      { organizationId: o.id, repoId: recent!.id, path: "a.ts", size: 1, content: "a" },
    ]);

    const result = await purgeExpiredData(db, o.id, NOW);
    expect(result).toEqual({ messages: 1, sandbox_logs: 1, run_events: 1, model_call_bodies: 1, doc_pages: 1, archived_code_index: 1 });
    expect((await db.select({ c: s.messages.content }).from(s.messages)).map((m) => m.c)).toEqual(["new"]);
    expect((await db.select({ e: s.runEvents.event }).from(s.runEvents)).map((r) => r.e)).toEqual([
      { type: "log", step: "s", message: "new output" },
      { type: "pr.opened", number: 1, url: "u" },
    ]);
    expect((await db.select().from(s.modelCalls)).length).toBe(2);
    expect((await db.select().from(s.modelCallBodies)).map((b) => b.callId)).toEqual([call2!.id]);
    expect((await db.select().from(s.docSources))[0]!.pageCount).toBe(1);
    expect((await db.select({ repo: s.codeFiles.repoId }).from(s.codeFiles)).map((f) => f.repo)).toEqual([recent!.id]);
    expect((await db.select().from(s.codeRepos).where(eq(s.codeRepos.id, archived!.id)))[0]).toMatchObject({ commitSha: null, fileCount: 0 });

    const [event] = await purges(o.id);
    expect(event).toMatchObject({ actorName: "System", source: "system", summary: expect.stringContaining("1 messages") });
    expect(event!.data).toMatchObject({ kinds: result, deleted: { messages: 1, "run events": 1, "sandbox log entries": 1 } });

    // Nothing left to delete: no second event.
    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({});
    expect(await purges(o.id)).toHaveLength(1);
  });

  it("keeps everything with the default settings except old model call bodies and archived indexes", async () => {
    const { org: o, session, run } = await org();
    await db.insert(s.messages).values({ organizationId: o.id, sessionId: session.id, role: "user", content: "ancient", createdAt: ago(3000) });
    await db.insert(s.runEvents).values({ organizationId: o.id, runId: run.id, event: { type: "log", step: "s", message: "x" }, createdAt: ago(3000) });
    expect(await purgeExpiredData(db, o.id, NOW)).toEqual({});
    expect(await purges(o.id)).toHaveLength(0);
  });

  it("only touches the organization it is given", async () => {
    const a = await org({ messages: 1 });
    const b = await org({});
    for (const x of [a, b]) await db.insert(s.messages).values({ organizationId: x.org.id, sessionId: x.session.id, role: "user", content: "old", createdAt: ago(5) });
    expect(await purgeExpiredData(db, a.org.id, NOW)).toEqual({ messages: 1 });
    expect(await db.select().from(s.messages).where(eq(s.messages.organizationId, b.org.id))).toHaveLength(1);
  });
});

describe("erasure requests", () => {
  async function withHistory() {
    const x = await org();
    const [sam] = await db.insert(s.users).values({ organizationId: x.org.id, name: "Sam Lee", email: "sam@acme.com", role: "member", githubLogin: "samlee" }).returning();
    const actor = { id: x.ana.id, name: "Ana Ruiz", kind: "person" as const };
    const samActor = { id: sam!.id, name: "Sam Lee", kind: "person" as const };
    await db.insert(s.auditEvents).values([
      auditEvent({ action: "sign_in.succeeded" }, { organizationId: x.org.id, actor: samActor, ip: "10.0.0.9" }),
      auditEvent({ action: "member.invited", target: { type: "person", id: sam!.id, name: "sam@acme.com" }, data: { role: "member" } }, { organizationId: x.org.id, actor }),
      auditEvent({ action: "team.member_added", target: { type: "team", id: "t1", name: "Samsung partners" }, data: { person: "Sam Lee" } }, { organizationId: x.org.id, actor }),
      auditEvent({ action: "member.removed", target: { type: "person", id: sam!.id, name: "Sam Lee" }, data: {} }, { organizationId: x.org.id, actor, ip: "10.0.0.1" }),
    ]);
    await db.insert(s.authSessions).values({ organizationId: x.org.id, userId: sam!.id, tokenHash: "h", expiresAt: new Date(Date.now() + DAY) } as never);
    await db.insert(s.messages).values({ organizationId: x.org.id, sessionId: x.session.id, role: "user", content: "my phone is 555-0100", authorId: sam!.id });
    return { ...x, sam: sam!, actor };
  }

  it("refuses people who are still members", async () => {
    const { org: o, sam, actor } = await withHistory();
    await failsWith(erasePersonalData(db, o.id, sam.id, { content: true, recordAs: actor }), /Remove the person/);
  });

  it("replaces the person everywhere with a pseudonym, keeps the audit trail, and records the erasure", async () => {
    const { org: o, sam, actor } = await withHistory();
    await db.update(s.users).set({ status: "removed", removedAt: NOW }).where(eq(s.users.id, sam.id));
    const exported = await exportPersonalData(db, o.id, sam.id, NOW);
    expect(exported.person).toMatchObject({ name: "Sam Lee", email: "sam@acme.com" });
    expect(exported.messages.map((m) => m.content)).toEqual(["my phone is 555-0100"]);
    expect(exported.auditLog.length).toBeGreaterThanOrEqual(3);
    // Their own IP address is theirs to have; the admin's who removed them is not.
    expect(exported.auditLog.find((e) => e.action === "sign_in.succeeded")!.ip).toBe("10.0.0.9");
    expect(exported.auditLog.find((e) => e.action === "member.removed")).toMatchObject({ actorName: "Ana Ruiz", ip: null });

    const result = await erasePersonalData(db, o.id, sam.id, { content: true, recordAs: actor, now: NOW });
    const pseudonym = erasedName(sam.id);
    expect(result).toMatchObject({ pseudonym, messages: 1, auditEvents: 4 });

    const [row] = await db.select().from(s.users).where(eq(s.users.id, sam.id));
    expect(row).toMatchObject({ name: pseudonym, email: `erased-${sam.id}@erased.invalid`, githubLogin: null, erasedAt: NOW });
    expect(await db.select().from(s.authSessions).where(eq(s.authSessions.userId, sam.id))).toHaveLength(0);
    expect((await db.select().from(s.messages).where(eq(s.messages.authorId, sam.id)))[0]!.content).toBe(ERASED_CONTENT);

    const events = await db.select().from(s.auditEvents).where(eq(s.auditEvents.organizationId, o.id)).orderBy(s.auditEvents.createdAt);
    const text = JSON.stringify(events);
    expect(text).not.toContain("Sam Lee");
    expect(text).not.toContain("sam@acme.com");
    expect(text).not.toContain("10.0.0.9");
    // Whole words only: "Samsung partners" is another team.
    expect(text).toContain("Samsung partners");
    expect(events.find((e) => e.action === "sign_in.succeeded")).toMatchObject({ actorId: sam.id, actorName: pseudonym, ip: null });
    expect(events.find((e) => e.action === "member.removed")).toMatchObject({ targetId: sam.id, summary: `Removed ${pseudonym} from the organization` });
    expect(events.find((e) => e.action === "team.member_added")!.data).toMatchObject({ person: pseudonym });
    expect(events.find((e) => e.action === "person.data_erased")).toMatchObject({ actorName: "Ana Ruiz", targetName: pseudonym });

    await failsWith(erasePersonalData(db, o.id, sam.id, { content: true, recordAs: actor }), /already erased/);
  });

  it("still refuses any other change to the audit log", async () => {
    const { org: o, sam, ana } = await withHistory();
    await failsWith(db.update(s.auditEvents).set({ summary: "edited" }).where(eq(s.auditEvents.organizationId, o.id)), /append-only/);
    // Naming someone whose erasure isn't recorded doesn't open the door.
    await failsWith(
      db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('gustwork.audit_erasure', ${ana.id}, true)`);
        await tx.update(s.auditEvents).set({ summary: "edited" }).where(eq(s.auditEvents.organizationId, o.id));
      }),
      /append-only/,
    );
    // Nor does an erased person allow changing who did what.
    await db.update(s.users).set({ status: "removed" }).where(eq(s.users.id, sam.id));
    await erasePersonalData(db, o.id, sam.id, { content: false, recordAs: { id: ana.id, name: "Ana Ruiz", kind: "person" } });
    await failsWith(
      db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('gustwork.audit_erasure', ${sam.id}, true)`);
        await tx.update(s.auditEvents).set({ actorId: ana.id }).where(eq(s.auditEvents.actorId, sam.id));
      }),
      /append-only/,
    );
  });
});
