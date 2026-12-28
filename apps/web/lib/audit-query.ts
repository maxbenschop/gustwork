import "server-only";
import { check, type Actor, type AuditAction, type StoredAuditEvent } from "@gustwork/core";
import { auditEvents, teams, workspaces } from "@gustwork/db";
import { and, desc, eq, gte, ilike, inArray, isNull, lt, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { isUuid, likeEscape, type AuditFilters } from "./audit-filters";
import { db } from "./db";

export const PAGE_SIZE = 50;
/** Queries that take longer than this are cancelled; the page asks to narrow the dates. */
export const QUERY_TIMEOUT_MS = 30_000;

/**
 * What part of the log someone may read (docs/audit-log.md, "Business unit admins"): all of it with
 * View audit log, or, for a business unit's admin, the events of their units: those whose actor was
 * on one of the units' teams when it happened, or whose target is one of the units, their teams or
 * their teams' workspaces (gustwork#217). Legal holds are left out.
 */
export type AuditScope = { kind: "organization" } | { kind: "units"; unitIds: string[]; teamIds: string[]; workspaceIds: string[] };
export const WHOLE_LOG: AuditScope = { kind: "organization" };

/** `me`'s part of the log, or null when they may read none of it. */
export async function auditScopeFor(me: Actor): Promise<AuditScope | null> {
  if (check(me, "view_audit_log").allowed) return WHOLE_LOG;
  const unitIds = [...(me.adminOf ?? [])];
  if (!unitIds.length) return null;
  const teamIds = (await db.select({ id: teams.id }).from(teams).where(inArray(teams.unitId, unitIds))).map((t) => t.id);
  const workspaceIds = teamIds.length ? (await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.teamId, teamIds))).map((w) => w.id) : [];
  return { kind: "units", unitIds, teamIds, workspaceIds };
}

const textArray = (ids: readonly string[]) => sql`array[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]`;

/** The events `scope` covers; undefined for the whole log. */
export function auditScopeWhere(scope: AuditScope): SQL | undefined {
  if (scope.kind === "organization") return undefined;
  const { unitIds, teamIds, workspaceIds } = scope;
  const target = (type: string, ids: readonly string[]) => (ids.length ? and(eq(auditEvents.targetType, type), inArray(auditEvents.targetId, [...ids])) : undefined);
  const inData = (key: string, ids: readonly string[]) => (ids.length ? inArray(sql`${auditEvents.data}->>${key}`, [...ids]) : undefined);
  const anyInData = (key: string, ids: readonly string[]) => (ids.length ? sql`jsonb_exists_any(${auditEvents.data}->${key}, ${textArray(ids)})` : undefined);
  const theirs =
    or(
      // The actor's teams when the event happened (stored by apps/web/lib/audit.ts).
      anyInData("actorTeamIds", teamIds),
      target("unit", unitIds),
      target("team", teamIds),
      target("workspace", workspaceIds),
      inData("workspaceId", workspaceIds),
      inData("teamId", teamIds),
      // Exports of a unit's own figures name the units they held.
      anyInData("unitIds", unitIds),
    ) ?? sql`false`;
  // Who is on legal hold and why is not a unit's to know, also when an owner on one of its teams placed the hold (gustwork#417).
  return and(theirs, notInArray(auditEvents.action, ["legal_hold.placed", "legal_hold.released"] satisfies AuditAction[]));
}

/** The WHERE clause for a set of filters, always scoped to one organization and to `scope`. `until` pins the newest event. */
export function auditWhere(orgId: string, f: AuditFilters, scope: AuditScope = WHOLE_LOG, until?: Date): SQL {
  const conds: (SQL | undefined)[] = [eq(auditEvents.organizationId, orgId), auditScopeWhere(scope)];
  if (f.category) conds.push(eq(auditEvents.category, f.category));
  if (f.action) conds.push(eq(auditEvents.action, f.action));
  if (f.actor) conds.push(f.actor === "system" ? and(isNull(auditEvents.actorId), eq(auditEvents.actorKind, "system")) : eq(auditEvents.actorId, f.actor));
  // The actor's teams when the event happened, not now (stored by apps/web/lib/audit.ts).
  if (f.team) conds.push(sql`${auditEvents.data}->'actorTeamIds' @> jsonb_build_array(${f.team}::text)`);
  if (f.workspace) {
    conds.push(or(sql`${auditEvents.data}->>'workspaceId' = ${f.workspace}`, and(eq(auditEvents.targetType, "workspace"), eq(auditEvents.targetId, f.workspace))));
  }
  // Days are UTC, like the export.
  if (f.from) conds.push(gte(auditEvents.createdAt, new Date(`${f.from}T00:00:00Z`)));
  if (f.to) conds.push(lt(auditEvents.createdAt, new Date(new Date(`${f.to}T00:00:00Z`).getTime() + 86_400_000)));
  if (until) conds.push(lte(auditEvents.createdAt, until));
  if (f.q) {
    const like = `%${likeEscape(f.q)}%`;
    conds.push(
      or(
        ilike(auditEvents.summary, like),
        ilike(auditEvents.actorName, like),
        ilike(auditEvents.targetName, like),
        eq(auditEvents.targetId, f.q),
        isUuid(f.q) ? eq(auditEvents.id, f.q) : undefined,
      ),
    );
  }
  return and(...conds)!;
}

const isTimeout = (e: unknown) => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === "57014") return true;
  return false;
};

/** One page of events plus the total, inside a statement timeout. */
export async function listAuditEvents(orgId: string, f: AuditFilters, scope: AuditScope = WHOLE_LOG): Promise<{ rows: StoredAuditEvent[]; total: number } | { timedOut: true }> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${QUERY_TIMEOUT_MS}`));
      const where = auditWhere(orgId, f, scope);
      // Sequential: a transaction holds one connection.
      const rows = await tx
        .select()
        .from(auditEvents)
        .where(where)
        .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
        .limit(PAGE_SIZE)
        .offset((f.page - 1) * PAGE_SIZE);
      const [{ total } = { total: 0 }] = await tx.select({ total: sql<number>`count(*)::int` }).from(auditEvents).where(where);
      return { rows: rows as StoredAuditEvent[], total };
    });
  } catch (e) {
    if (isTimeout(e)) return { timedOut: true };
    throw e;
  }
}

/** Everyone who appears as an actor, including people who have since been removed. */
export async function auditActors(orgId: string, scope: AuditScope = WHOLE_LOG) {
  return db
    .selectDistinctOn([auditEvents.actorId], { id: auditEvents.actorId, name: auditEvents.actorName, kind: auditEvents.actorKind })
    .from(auditEvents)
    .where(and(eq(auditEvents.organizationId, orgId), auditScopeWhere(scope)))
    .orderBy(auditEvents.actorId, desc(auditEvents.createdAt));
}

export async function oldestAuditEvent(orgId: string, scope: AuditScope = WHOLE_LOG): Promise<Date | null> {
  const [row] = await db.select({ at: auditEvents.createdAt }).from(auditEvents).where(and(eq(auditEvents.organizationId, orgId), auditScopeWhere(scope))).orderBy(auditEvents.createdAt).limit(1);
  return row?.at ?? null;
}

/**
 * Streams every matching event, newest first, in batches using keyset pagination
 * (stable while new events arrive, since `until` pins the newest one).
 */
export async function* streamAuditEvents(orgId: string, f: AuditFilters, until: Date, scope: AuditScope = WHOLE_LOG, batch = 1000): AsyncGenerator<StoredAuditEvent> {
  // The last row's own (time, id), not a lookup of it: the retention purge may delete
  // that row between batches. The time travels as text because Postgres keeps
  // microseconds and a JavaScript Date only milliseconds.
  let cursor: { at: string; id: string } | null = null;
  const where = auditWhere(orgId, f, scope, until);
  for (;;) {
    const after: SQL | undefined = cursor ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined;
    const page: { row: typeof auditEvents.$inferSelect; at: string }[] = await db
      .select({ row: auditEvents, at: sql<string>`${auditEvents.createdAt}::text` })
      .from(auditEvents)
      .where(and(where, after))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(batch);
    for (const { row } of page) yield row as StoredAuditEvent;
    if (page.length < batch) return;
    const last = page[page.length - 1]!;
    cursor = { at: last.at, id: last.row.id };
  }
}

export async function countAuditEvents(orgId: string, f: AuditFilters, until?: Date, scope: AuditScope = WHOLE_LOG): Promise<number> {
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents).where(auditWhere(orgId, f, scope, until));
  return n;
}
