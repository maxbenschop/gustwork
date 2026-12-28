/**
 * Legal holds and deleting one session (gustwork#223, docs/data.md).
 *
 * - `holdsOf`, `sessionHold`, `workspaceHold`, `personHold`: the hold, if any, that keeps a session,
 *   a workspace or a person's data from being deleted (`holdOn` in @gustwork/core decides).
 * - `deleteSessionData`: deletes one session with its messages, plans, plan versions, comments and
 *   runs (with their events and stored model call bodies), and nothing else. The web app's "Delete
 *   session" and the purge of the "Sessions and plans" kind both use it; neither checks holds here.
 */

import { holdOn, type LegalHold } from "@gustwork/core";
import { and, count, eq, inArray, or } from "drizzle-orm";
import type { Db } from "./index";
import { legalHolds, messages, modelCallBodies, modelCalls, plans, runs, sessions } from "./schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Pick<Db, "select" | "selectDistinct">;

/** Every hold of the organization, oldest first. */
export async function holdsOf(db: Reader, organizationId: string): Promise<LegalHold[]> {
  return db
    .select({ id: legalHolds.id, kind: legalHolds.kind, targetId: legalHolds.targetId, targetName: legalHolds.targetName, reason: legalHolds.reason })
    .from(legalHolds)
    .where(eq(legalHolds.organizationId, organizationId))
    .orderBy(legalHolds.createdAt);
}

/** The hold that keeps this session: on the session, its workspace, or the person who started it. */
export async function sessionHold(db: Reader, organizationId: string, sessionId: string): Promise<LegalHold | null> {
  const holds = await holdsOf(db, organizationId);
  if (!holds.length) return null;
  const [s] = await db.select({ workspaceId: sessions.workspaceId, createdBy: sessions.createdBy }).from(sessions).where(eq(sessions.id, sessionId));
  if (!s) return null;
  // Runs a teammate started in it and messages they wrote are part of it too: a hold on them keeps the session.
  // Sequential: `db` may be a transaction, which holds one connection.
  const starters = await db.selectDistinct({ id: runs.createdBy }).from(runs).where(eq(runs.sessionId, sessionId));
  const authors = await db.selectDistinct({ id: messages.authorId }).from(messages).where(eq(messages.sessionId, sessionId));
  return holdOn(holds, { sessionIds: [sessionId], workspaceIds: [s.workspaceId], personIds: [s.createdBy, ...starters.map((r) => r.id), ...authors.map((r) => r.id)] });
}

/** The hold that keeps anything in this workspace: on the workspace, one of its sessions, or someone who started work in it. */
export async function workspaceHold(db: Reader, organizationId: string, workspaceId: string): Promise<LegalHold | null> {
  const holds = await holdsOf(db, organizationId);
  if (!holds.length) return null;
  const onWorkspace = holdOn(holds, { workspaceIds: [workspaceId] });
  if (onWorkspace) return onWorkspace;
  const sessionIds = holds.filter((h) => h.kind === "session").map((h) => h.targetId);
  const personIds = holds.filter((h) => h.kind === "person").map((h) => h.targetId);
  const [heldSession] = sessionIds.length ? await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.id, sessionIds))).limit(1) : [];
  if (heldSession) return holdOn(holds, { sessionIds: [heldSession.id] });
  if (!personIds.length) return null;
  const [bySession] = await db.select({ by: sessions.createdBy }).from(sessions).where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.createdBy, personIds))).limit(1);
  const [byRun] = bySession ? [] : await db.select({ by: runs.createdBy }).from(runs).where(and(eq(runs.workspaceId, workspaceId), inArray(runs.createdBy, personIds))).limit(1);
  const [byMessage] =
    bySession || byRun
      ? []
      : await db
          .select({ by: messages.authorId })
          .from(messages)
          .innerJoin(sessions, eq(sessions.id, messages.sessionId))
          .where(and(eq(sessions.workspaceId, workspaceId), inArray(messages.authorId, personIds)))
          .limit(1);
  const who = bySession?.by ?? byRun?.by ?? byMessage?.by;
  return who ? holdOn(holds, { personIds: [who] }) : null;
}

/** The hold on this person, if any: their personal data can't be erased while it stands. */
export async function personHold(db: Reader, organizationId: string, userId: string): Promise<LegalHold | null> {
  return holdOn(await holdsOf(db, organizationId), { personIds: [userId] });
}

export interface DeletedSession {
  messages: number;
  plans: number;
  runs: number;
}

/**
 * Deletes one session and everything that belongs to it, in the caller's transaction: its runs
 * (with their events, sandbox access, pull request records and stored model call bodies; call
 * metadata stays for usage and budgets, like a workspace's), then the session, whose messages,
 * plans, plan versions, reviews, comments and notifications go with it through foreign keys.
 * Runs of the session in other workspaces (a change across repositories) go too.
 */
export async function deleteSessionData(tx: Tx | Db, sessionId: string): Promise<DeletedSession> {
  // Sequential: a transaction holds one connection.
  const [m] = await tx.select({ n: count() }).from(messages).where(eq(messages.sessionId, sessionId));
  const [p] = await tx.select({ n: count() }).from(plans).where(eq(plans.sessionId, sessionId));
  const runIds = tx.select({ id: runs.id }).from(runs).where(eq(runs.sessionId, sessionId));
  await tx.delete(modelCallBodies).where(inArray(modelCallBodies.callId, tx.select({ id: modelCalls.id }).from(modelCalls).where(inArray(modelCalls.runId, runIds))));
  const gone = await tx.delete(runs).where(eq(runs.sessionId, sessionId)).returning({ id: runs.id });
  await tx.delete(sessions).where(eq(sessions.id, sessionId));
  return { messages: m?.n ?? 0, plans: p?.n ?? 0, runs: gone.length };
}

/** Runs of the session that are queued, running or taken over: a session is never deleted under them. */
export async function activeSessionRuns(db: Reader, sessionId: string): Promise<number> {
  const [r] = await db
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), or(eq(runs.status, "queued"), eq(runs.status, "running"), eq(runs.status, "taken_over"))));
  return r?.n ?? 0;
}
