/**
 * Data retention, erasure and personal data export (HALL-68, docs/data.md).
 *
 * - `purgeExpiredData`: the nightly purge. Deletes each kind of data past its retention
 *   (RETENTION_KINDS in @gustwork/core), per workspace where a business unit or workspace sets its
 *   own (gustwork#223), in batches, skips what a legal hold covers, and records what it deleted and
 *   kept in the audit log as System.
 * - `erasePersonalData`: replaces a removed person's name, email and IP with a pseudonym everywhere
 *   Gustwork keeps them, the audit log included (migration 0024 allows exactly that update), and
 *   deletes their sign-in records. Optionally replaces what they wrote.
 * - `exportPersonalData`: everything Gustwork keeps about one person, as JSON.
 */

import { RETENTION_INFO, SANDBOX_LOG_EVENT_TYPES, SYSTEM_ACTOR, auditEvent, heldSentence, retentionCutoff, retentionDays, scopedRetentionDays, type AuditActor, type RetentionKind } from "@gustwork/core";
import { and, asc, count, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { deleteSessionData, holdsOf, personHold } from "./holds";
import type { Db } from "./index";
import {
  businessUnits,
  apiTokens,
  auditEvents,
  authSessions,
  codeFiles,
  codeRepos,
  codeSymbols,
  comments,
  deviceCodes,
  docPages,
  docSources,
  githubClaimStates,
  identities,
  identityProviders,
  invitations,
  joinRequests,
  messages,
  modelCallBodies,
  modelCalls,
  notificationMutes,
  notifications,
  notificationSettings,
  organizations,
  planReviews,
  planVersions,
  runEvents,
  runs,
  sandboxSessions,
  scimGroupMembers,
  sessions,
  passkeys,
  signInLinks,
  teamMembers,
  teams,
  users,
  workspaces,
} from "./schema";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Rows per delete statement: short transactions, so the purge never holds long locks. */
const PURGE_BATCH = 5_000;
/** Whole sessions per round of the "Sessions and plans" kind: each is deleted in a transaction of its own. */
const SESSION_BATCH = 200;
const DAY = 86_400_000;

async function deleteInBatches(run: () => Promise<number>, batch = PURGE_BATCH): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await run();
    total += n;
    if (n < batch) return total;
  }
}

export type PurgeResult = Partial<Record<RetentionKind, number>>;

/** `col in ids`, or false for no ids (an empty `in ()` is not SQL). */
const anyIn = (col: PgColumn, ids: readonly string[]): SQL => (ids.length ? inArray(col, [...ids]) : sql`false`);
/** Not held, where a null (a row with no author, say) counts as not held. */
const notHeld = (held: SQL) => sql`not coalesce((${held}), false)`;
const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/**
 * Deletes what is past its retention, kind by kind, and records one `data.purged` event with the
 * counts when anything went or was kept under a legal hold. Safe to run again: a second run finds nothing.
 *
 * Each workspace's period is the strictest of the organization's, its business unit's and its own
 * (`scopedRetentionDays`, gustwork#223); data that belongs to no workspace follows the organization.
 * What a legal hold covers (holds.ts) is skipped and counted in the event's `skipped`.
 */
export async function purgeExpiredData(db: Db, organizationId: string, now = new Date()): Promise<PurgeResult> {
  const [org] = await db.select({ retention: organizations.retention, longer: organizations.retentionScopesLonger }).from(organizations).where(eq(organizations.id, organizationId));
  if (!org) return {};
  const org_ = organizationId;
  const deleted: PurgeResult = {};
  const skipped: PurgeResult = {};
  const periods: Partial<Record<RetentionKind, number[]>> = {};
  const add = (into: PurgeResult, kind: RetentionKind, n: number) => (into[kind] = (into[kind] ?? 0) + n);

  const scopes = await db
    .select({ id: workspaces.id, own: workspaces.retention, unit: businessUnits.retention })
    .from(workspaces)
    .leftJoin(teams, eq(teams.id, workspaces.teamId))
    .leftJoin(businessUnits, eq(businessUnits.id, teams.unitId))
    .where(eq(workspaces.organizationId, org_));
  /** Workspaces grouped by their period for `kind`; those that keep it are left out. */
  const groups = (kind: RetentionKind) => {
    const by = new Map<number, string[]>();
    for (const w of scopes) {
      const days = scopedRetentionDays(org.retention, org.longer, [w.unit, w.own], kind);
      if (days !== null) by.set(days, [...(by.get(days) ?? []), w.id]);
    }
    const list = [...by].sort(([a], [b]) => a - b).map(([days, ids]) => ({ days, before: new Date(now.getTime() - days * DAY), ids }));
    if (list.length) periods[kind] = list.map((g) => g.days);
    return list;
  };
  const runsIn = (ids: string[]) => db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, ids));

  // Legal holds: the sessions and runs they cover, as subqueries. Null when there are none.
  const holds = await holdsOf(db, org_);
  const heldOf = (kind: string) => holds.filter((h) => h.kind === kind).map((h) => h.targetId);
  const [heldWs, heldS, heldP] = [heldOf("workspace"), heldOf("session"), heldOf("person")];
  const heldSessions = holds.length
    ? db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.organizationId, org_),
            or(
              anyIn(sessions.workspaceId, heldWs),
              anyIn(sessions.id, heldS),
              anyIn(sessions.createdBy, heldP),
              // A held person's run or message in someone else's session keeps that session.
              heldP.length ? sql`${sessions.id} in (select ${runs.sessionId} from ${runs} where ${anyIn(runs.createdBy, heldP)})` : undefined,
              heldP.length ? sql`${sessions.id} in (select ${messages.sessionId} from ${messages} where ${anyIn(messages.authorId, heldP)})` : undefined,
            ),
          ),
        )
    : null;
  const heldRuns = heldSessions
    ? db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.organizationId, org_), or(anyIn(runs.workspaceId, heldWs), inArray(runs.sessionId, heldSessions), anyIn(runs.createdBy, heldP))))
    : null;

  /** Deletes rows of `table` that are `due` and not `held`, in batches, and counts the held ones. */
  async function sweep(kind: RetentionKind, table: PgTable, idCol: PgColumn, due: SQL, held: SQL | null) {
    add(
      deleted,
      kind,
      await deleteInBatches(async () => {
        const ids = db.select({ id: idCol }).from(table).where(held ? and(due, notHeld(held)) : due).limit(PURGE_BATCH);
        return (await db.delete(table).where(inArray(idCol, ids)).returning({ id: idCol })).length;
      }),
    );
    if (held) add(skipped, kind, (await db.select({ n: count() }).from(table).where(and(due, held)))[0]?.n ?? 0);
  }

  // Whole sessions first: what goes with them needn't be swept again below.
  for (const g of groups("sessions")) {
    const inactive = and(
      eq(sessions.organizationId, org_),
      inArray(sessions.workspaceId, g.ids),
      lt(sessions.createdAt, g.before),
      sql`not exists (select 1 from ${messages} where ${messages.sessionId} = ${sessions.id} and ${messages.createdAt} >= ${at(g.before)})`,
      sql`not exists (select 1 from ${runs} where ${runs.sessionId} = ${sessions.id} and (greatest(${runs.createdAt}, ${runs.finishedAt}) >= ${at(g.before)} or ${runs.status} in ('queued', 'running', 'taken_over')))`,
    )!;
    const held = heldSessions ? inArray(sessions.id, heldSessions) : null;
    add(
      deleted,
      "sessions",
      await deleteInBatches(async () => {
        const due = await db.select({ id: sessions.id }).from(sessions).where(held ? and(inactive, notHeld(held)) : inactive).limit(SESSION_BATCH);
        for (const { id } of due) await db.transaction((tx) => deleteSessionData(tx, id));
        return due.length;
      }, SESSION_BATCH),
    );
    if (held) add(skipped, "sessions", (await db.select({ n: count() }).from(sessions).where(and(inactive, held)))[0]?.n ?? 0);
  }

  for (const g of groups("messages")) {
    const due = and(eq(messages.organizationId, org_), inArray(messages.sessionId, db.select({ id: sessions.id }).from(sessions).where(inArray(sessions.workspaceId, g.ids))), lt(messages.createdAt, g.before))!;
    await sweep("messages", messages, messages.id, due, heldSessions ? inArray(messages.sessionId, heldSessions) : null);
  }

  // Sandbox logs before run events: when both are set, the shorter one usually is the logs'.
  for (const g of groups("sandbox_logs")) {
    const due = and(eq(runEvents.organizationId, org_), inArray(runEvents.runId, runsIn(g.ids)), lt(runEvents.createdAt, g.before), inArray(sql`${runEvents.event}->>'type'`, [...SANDBOX_LOG_EVENT_TYPES]))!;
    await sweep("sandbox_logs", runEvents, runEvents.id, due, heldRuns ? inArray(runEvents.runId, heldRuns) : null);
  }

  for (const g of groups("run_events")) {
    const due = and(eq(runEvents.organizationId, org_), inArray(runEvents.runId, runsIn(g.ids)), lt(runEvents.createdAt, g.before))!;
    await sweep("run_events", runEvents, runEvents.id, due, heldRuns ? inArray(runEvents.runId, heldRuns) : null);
  }

  // Model call bodies: by their run's workspace; calls of no run (or a deleted one) follow the organization.
  const heldCalls = heldRuns
    ? inArray(modelCallBodies.callId, db.select({ id: modelCalls.id }).from(modelCalls).where(or(inArray(modelCalls.runId, heldRuns), anyIn(modelCalls.userId, heldP))))
    : null;
  for (const g of groups("model_call_bodies")) {
    const due = and(eq(modelCallBodies.organizationId, org_), inArray(modelCallBodies.callId, db.select({ id: modelCalls.id }).from(modelCalls).where(inArray(modelCalls.runId, runsIn(g.ids)))), lt(modelCallBodies.createdAt, g.before))!;
    await sweep("model_call_bodies", modelCallBodies, modelCallBodies.callId, due, heldCalls);
  }
  const bodiesBefore = retentionCutoff(org.retention, "model_call_bodies", now);
  if (bodiesBefore) {
    const due = and(eq(modelCallBodies.organizationId, org_), inArray(modelCallBodies.callId, db.select({ id: modelCalls.id }).from(modelCalls).where(isNull(modelCalls.runId))), lt(modelCallBodies.createdAt, bodiesBefore))!;
    await sweep("model_call_bodies", modelCallBodies, modelCallBodies.callId, due, heldCalls);
  }

  for (const g of groups("doc_pages")) {
    const due = and(eq(docPages.organizationId, org_), inArray(docPages.sourceId, db.select({ id: docSources.id }).from(docSources).where(inArray(docSources.workspaceId, g.ids))), lt(docPages.createdAt, g.before))!;
    const held = heldWs.length ? inArray(docPages.sourceId, db.select({ id: docSources.id }).from(docSources).where(inArray(docSources.workspaceId, heldWs))) : null;
    await sweep("doc_pages", docPages, docPages.id, due, held);
  }
  if (deleted.doc_pages)
    await db
      .update(docSources)
      .set({ pageCount: sql`(select count(*)::int from ${docPages} where ${docPages.sourceId} = ${docSources.id})` })
      .where(eq(docSources.organizationId, org_));

  // The organization's own: archived repositories aren't any workspace's.
  const archivedBefore = retentionCutoff(org.retention, "archived_code_index", now);
  if (archivedBefore) {
    periods.archived_code_index = [retentionDays(org.retention, "archived_code_index")!];
    const due = await db
      .select({ id: codeRepos.id })
      .from(codeRepos)
      .where(and(eq(codeRepos.organizationId, org_), isNotNull(codeRepos.archivedAt), lt(codeRepos.archivedAt, archivedBefore), or(isNotNull(codeRepos.commitSha), sql`${codeRepos.fileCount} > 0`)));
    for (const repo of due)
      await db.transaction(async (tx) => {
        await tx.delete(codeSymbols).where(eq(codeSymbols.repoId, repo.id));
        await tx.delete(codeFiles).where(eq(codeFiles.repoId, repo.id));
        await tx
          .update(codeRepos)
          .set({ commitSha: null, indexedAt: null, fileCount: 0, bytes: 0, symbolCount: 0, status: "queued", notes: "Archived on GitHub: its index was deleted after the retention period." })
          .where(eq(codeRepos.id, repo.id));
      });
    deleted.archived_code_index = due.length;
  }

  const positive = (r: PurgeResult) => Object.fromEntries(Object.entries(r).filter(([, n]) => n > 0)) as PurgeResult;
  const units = (r: PurgeResult) => Object.fromEntries(Object.entries(r).map(([k, n]) => [RETENTION_INFO[k as RetentionKind].unit, n]));
  const counted = positive(deleted);
  const kept = positive(skipped);
  if (Object.keys(counted).length || Object.keys(kept).length) {
    const touched = [...new Set([...Object.keys(counted), ...Object.keys(kept)])] as RetentionKind[];
    await db.insert(auditEvents).values(
      auditEvent(
        {
          action: "data.purged",
          data: {
            deleted: units(counted),
            kinds: counted,
            ...(Object.keys(kept).length ? { skipped: units(kept), skippedKinds: kept } : {}),
            // The cut-off of the longest period in force for each kind, and every period (in days) applied.
            before: Object.fromEntries(touched.map((k) => [k, new Date(now.getTime() - Math.max(...(periods[k] ?? [0])) * DAY).toISOString()])),
            periods: Object.fromEntries(touched.map((k) => [k, periods[k] ?? []])),
          },
        },
        { organizationId, actor: SYSTEM_ACTOR },
      ),
    );
  }
  return counted;
}

// ── Erasure ─────────────────────────────────────────────────────────────────

/** "Former member 3f2a": stable for a person, so their events still read as one person's. */
export const erasedName = (userId: string) => `Former member ${userId.replace(/-/g, "").slice(0, 6)}`;
export const erasedEmail = (userId: string) => `erased-${userId}@erased.invalid`;
export const ERASED_CONTENT = "[Removed at the person's request]";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class ErasureError extends Error {}

export interface ErasureResult {
  pseudonym: string;
  auditEvents: number;
  messages: number;
  comments: number;
}

/**
 * Erases a removed person's personal data, in one transaction (pass a transaction to make it part
 * of a larger one). Their row stays, so what they did still hangs together, under a pseudonym.
 * `content`: also replace the messages and comments they wrote. With `recordAs`, records
 * `person.data_erased` itself; the web app records it with `withAudit` instead.
 */
export async function erasePersonalData(
  db: Db | Tx,
  organizationId: string,
  userId: string,
  opts: { content: boolean; recordAs?: AuditActor; ip?: string | null; now?: Date },
): Promise<ErasureResult> {
  const now = opts.now ?? new Date();
  return db.transaction(async (tx) => {
    const [person] = await tx.select().from(users).where(and(eq(users.id, userId), eq(users.organizationId, organizationId)));
    if (!person) throw new ErasureError("No such person.");
    if (person.erasedAt) throw new ErasureError("Their personal data was already erased.");
    if (person.status !== "removed") throw new ErasureError("Remove the person from the organization first.");
    // A legal hold on the person keeps what they did as it is (gustwork#223). Whoever erases also places holds.
    const hold = await personHold(tx, organizationId, userId);
    if (hold) throw new ErasureError(heldSentence("Their data", hold, { details: true }).replace("can't be deleted", "can't be erased"));
    const pseudonym = erasedName(userId);
    const email = erasedEmail(userId);

    await tx
      .update(users)
      .set({ name: pseudonym, email, githubLogin: null, githubUserId: null, idpGroups: null, scimExternalId: null, scimProfile: null, scimProviderId: null, identityProviderId: null, roleManagedBy: null, lastActiveAt: null, lastSignInAt: null, awayUntil: null, erasedAt: now })
      .where(eq(users.id, userId));
    for (const [table, col] of [
      [identities, identities.userId],
      [authSessions, authSessions.userId],
      [signInLinks, signInLinks.userId],
      [passkeys, passkeys.userId],
      [apiTokens, apiTokens.userId],
      [deviceCodes, deviceCodes.userId],
      [notifications, notifications.userId],
      [notificationMutes, notificationMutes.userId],
      [notificationSettings, notificationSettings.userId],
      [scimGroupMembers, scimGroupMembers.userId],
      [teamMembers, teamMembers.userId],
      [githubClaimStates, githubClaimStates.userId],
    ] as const)
      await tx.delete(table).where(eq(col, userId));
    await tx.delete(invitations).where(and(eq(invitations.organizationId, organizationId), sql`lower(${invitations.email}) = lower(${person.email})`));
    await tx.delete(joinRequests).where(and(eq(joinRequests.organizationId, organizationId), sql`lower(${joinRequests.email}) = lower(${person.email})`));
    await tx.update(sandboxSessions).set({ userName: pseudonym, userEmail: "", clientIp: null }).where(eq(sandboxSessions.userId, userId));
    await tx.update(comments).set({ author: pseudonym }).where(eq(comments.authorId, userId));

    let msgCount = 0;
    let commentCount = 0;
    if (opts.content) {
      msgCount = (await tx.update(messages).set({ content: ERASED_CONTENT }).where(and(eq(messages.authorId, userId), eq(messages.role, "user"))).returning({ id: messages.id })).length;
      commentCount = (await tx.update(comments).set({ body: ERASED_CONTENT, quote: "" }).where(eq(comments.authorId, userId)).returning({ id: comments.id })).length;
    }

    const audited = await rewriteAuditEvents(tx, organizationId, userId, { name: person.name, email: person.email }, { name: pseudonym, email });

    const result = { pseudonym, auditEvents: audited, messages: msgCount, comments: commentCount };
    if (opts.recordAs) await tx.insert(auditEvents).values({ ...auditEvent(erasureEvent(userId, result, opts.content), { organizationId, actor: opts.recordAs, ip: opts.ip ?? null }), createdAt: sql`clock_timestamp()` });
    return result;
  });
}

/** The `person.data_erased` audit event for an erasure. */
export const erasureEvent = (userId: string, r: ErasureResult, content: boolean) => ({
  action: "person.data_erased" as const,
  target: { type: "person", id: userId, name: r.pseudonym },
  data: { auditEvents: r.auditEvents, messages: r.messages, comments: r.comments, content },
});

/**
 * Replaces the person's name (as a whole word) and email in every audit event of the organization
 * that mentions them, and drops the IP of the events they did. Names shorter than 3 characters are
 * only replaced where the event is about them (actor or target), not inside other events' text.
 */
async function rewriteAuditEvents(tx: Tx, organizationId: string, userId: string, from: { name: string; email: string }, to: { name: string; email: string }): Promise<number> {
  await tx.execute(sql`select set_config('gustwork.audit_erasure', ${userId}, true)`);
  const nameRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(from.name)}(?![\\p{L}\\p{N}])`, "gu");
  const emailRe = new RegExp(escapeRegExp(from.email), "gi");
  const mentions = from.name.length >= 3;
  const nameLike = `%${from.name.replace(/[%_\\]/g, "\\$&")}%`;
  const emailLike = `%${from.email.replace(/[%_\\]/g, "\\$&")}%`;
  const rows = await tx
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.organizationId, organizationId),
        or(
          eq(auditEvents.actorId, userId),
          eq(auditEvents.targetId, userId),
          sql`(${auditEvents.summary} || ${auditEvents.data}::text || ${auditEvents.changes}::text || coalesce(${auditEvents.targetName}, '')) ilike ${emailLike}`,
          mentions ? sql`(${auditEvents.summary} || ${auditEvents.data}::text || ${auditEvents.changes}::text) like ${nameLike}` : undefined,
        ),
      ),
    );
  const swap = (s: string) => s.replace(emailRe, to.email).replace(nameRe, to.name);
  const swapDeep = (v: unknown): unknown =>
    typeof v === "string" ? swap(v) : Array.isArray(v) ? v.map(swapDeep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swapDeep(x)])) : v;
  let n = 0;
  for (const e of rows) {
    const own = e.actorId === userId;
    const about = e.targetId === userId;
    const next = {
      actorName: own ? to.name : e.actorName,
      targetName: about ? to.name : e.targetName === null ? null : swap(e.targetName),
      summary: swap(about && e.targetName ? e.summary.split(e.targetName).join(to.name) : e.summary),
      data: swapDeep(e.data) as Record<string, unknown>,
      changes: swapDeep(e.changes) as typeof e.changes,
      ip: own ? null : e.ip,
    };
    if (JSON.stringify(next) === JSON.stringify({ actorName: e.actorName, targetName: e.targetName, summary: e.summary, data: e.data, changes: e.changes, ip: e.ip })) continue;
    await tx.update(auditEvents).set(next).where(eq(auditEvents.id, e.id));
    n++;
  }
  return n;
}

// ── Export ──────────────────────────────────────────────────────────────────

/** Everything Gustwork keeps about one person (docs/data.md "Exporting a person's data"). Not in a transaction: it reads side by side. */
export async function exportPersonalData(db: Db, organizationId: string, userId: string, now = new Date()) {
  const [person] = await db.select().from(users).where(and(eq(users.id, userId), eq(users.organizationId, organizationId)));
  if (!person) throw new ErasureError("No such person.");
  const [teamRows, idRows, tokenRows, sessionRows, messageRows, commentRows, versionRows, reviewRows, runRows, sandboxRows, callTotals, auditRows] = await Promise.all([
    db.select({ id: teams.id, name: teams.name, lead: teamMembers.lead }).from(teamMembers).innerJoin(teams, eq(teams.id, teamMembers.teamId)).where(eq(teamMembers.userId, userId)),
    db.select({ provider: identityProviders.name, subject: identities.subject, email: identities.email, createdAt: identities.createdAt }).from(identities).innerJoin(identityProviders, eq(identityProviders.id, identities.providerId)).where(eq(identities.userId, userId)),
    db.select({ name: apiTokens.name, createdAt: apiTokens.createdAt, lastUsedAt: apiTokens.lastUsedAt, revokedAt: apiTokens.revokedAt }).from(apiTokens).where(eq(apiTokens.userId, userId)),
    db.select({ id: sessions.id, title: sessions.title, createdAt: sessions.createdAt }).from(sessions).where(and(eq(sessions.organizationId, organizationId), eq(sessions.createdBy, userId))).orderBy(asc(sessions.createdAt)),
    db.select({ id: messages.id, sessionId: messages.sessionId, content: messages.content, createdAt: messages.createdAt }).from(messages).where(and(eq(messages.organizationId, organizationId), eq(messages.authorId, userId))).orderBy(asc(messages.createdAt)),
    db.select({ id: comments.id, planVersionId: comments.planVersionId, quote: comments.quote, body: comments.body, createdAt: comments.createdAt }).from(comments).where(and(eq(comments.organizationId, organizationId), eq(comments.authorId, userId))).orderBy(asc(comments.createdAt)),
    db.select({ id: planVersions.id, planId: planVersions.planId, version: planVersions.version, createdAt: planVersions.createdAt }).from(planVersions).where(and(eq(planVersions.organizationId, organizationId), eq(planVersions.createdBy, userId))),
    db.select({ planVersionId: planReviews.planVersionId, state: planReviews.state, createdAt: planReviews.createdAt }).from(planReviews).where(and(eq(planReviews.organizationId, organizationId), eq(planReviews.reviewerId, userId))),
    db.select({ id: runs.id, blueprint: runs.blueprint, status: runs.status, createdAt: runs.createdAt }).from(runs).where(and(eq(runs.organizationId, organizationId), eq(runs.createdBy, userId))).orderBy(asc(runs.createdAt)),
    db.select({ runId: sandboxSessions.runId, via: sandboxSessions.via, connectedAt: sandboxSessions.connectedAt, endedAt: sandboxSessions.endedAt, clientIp: sandboxSessions.clientIp, createdAt: sandboxSessions.createdAt }).from(sandboxSessions).where(eq(sandboxSessions.userId, userId)),
    db.select({ calls: sql<number>`count(*)::int`, costUsd: sql<number | null>`sum(${modelCalls.costUsd})` }).from(modelCalls).where(and(eq(modelCalls.organizationId, organizationId), eq(modelCalls.userId, userId))),
    db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.organizationId, organizationId), or(eq(auditEvents.actorId, userId), eq(auditEvents.targetId, userId))))
      .orderBy(asc(auditEvents.createdAt)),
  ]);
  return {
    format: "gustwork-personal-data-export",
    version: 1,
    exportedAt: now.toISOString(),
    person: {
      id: person.id,
      name: person.name,
      email: person.email,
      role: person.role,
      status: person.status,
      githubLogin: person.githubLogin,
      githubUserId: person.githubUserId,
      identityProviderGroups: person.idpGroups,
      scimExternalId: person.scimExternalId,
      createdAt: person.createdAt,
      lastActiveAt: person.lastActiveAt,
      lastSignInAt: person.lastSignInAt,
      removedAt: person.removedAt,
      erasedAt: person.erasedAt,
    },
    teams: teamRows,
    signInIdentities: idRows,
    cliTokens: tokenRows,
    sessionsStarted: sessionRows,
    messages: messageRows,
    comments: commentRows,
    planVersions: versionRows,
    planReviews: reviewRows,
    runsStarted: runRows,
    sandboxAccess: sandboxRows,
    modelCalls: callTotals[0] ?? { calls: 0, costUsd: null },
    // Events someone else did to the person: that someone's IP address is their personal data, not this person's.
    auditLog: auditRows.map((e) => (e.actorId === userId ? e : { ...e, ip: null })),
  };
}

/** People whose data can be erased: removed and not yet erased. */
export const erasable = and(eq(users.status, "removed"), isNull(users.erasedAt));
