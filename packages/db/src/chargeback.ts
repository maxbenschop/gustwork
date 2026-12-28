/**
 * Closed months (gustwork#224, docs/business-units.md "Chargeback"). Spend is charged the way teams
 * and units are set up now, so moving a team or changing a cost centre would rewrite earlier months.
 * Closing a month copies each of its runs' team, business unit and cost centre into
 * `chargeback_runs`; Usage and the chargeback read a closed month from there, an open one as before.
 *
 * Every function takes a handle scoped to one organization.
 */
import { and, eq, exists, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { billedTeam } from "./policy";
import { businessUnits, chargebackMonths, chargebackRuns, modelCalls, runs, teams, workspaces } from "./schema";

type AnyDb = NodePgDatabase<any>;

/** "2026-11": the month `d` is in (UTC). */
export const monthOf = (d: Date) => d.toISOString().slice(0, 7);
const bounds = (month: string) => {
  const from = new Date(`${month}-01T00:00:00Z`);
  return { from, to: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1)) };
};
/** A month key as "2026-11", and nothing else. */
export const isMonth = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

export interface ChargedTo {
  team: { id: string; name: string } | null;
  unit: { id: string; name: string } | null;
  costCentre: string | null;
}

export interface MonthState {
  month: string;
  closedAt: Date | null;
  closedBy: string | null;
  reopenedAt: Date | null;
  reopenedBy: string | null;
}

/** The month's row, or null when it was never closed. Closed when `closedAt` is set. */
export async function monthState(db: AnyDb, month: string): Promise<MonthState | null> {
  const [row] = await db.select().from(chargebackMonths).where(eq(chargebackMonths.month, month));
  return row ? { month: row.month, closedAt: row.closedAt, closedBy: row.closedBy, reopenedAt: row.reopenedAt, reopenedBy: row.reopenedBy } : null;
}

/** What each run of a closed month is charged to, by run id; null when the month is open. */
export async function chargebackSnapshot(db: AnyDb, month: string): Promise<Map<string, ChargedTo> | null> {
  const state = await monthState(db, month);
  if (!state?.closedAt) return null;
  const rows = await db.select().from(chargebackRuns).where(eq(chargebackRuns.month, month));
  return new Map(
    rows.map((r) => [
      r.runId,
      {
        team: r.teamId ? { id: r.teamId, name: r.teamName ?? "" } : null,
        unit: r.unitId ? { id: r.unitId, name: r.unitName ?? "" } : null,
        costCentre: r.costCentre,
      },
    ]),
  );
}

const unit = alias(businessUnits, "unit");
const trimmed = (c: unknown) => sql`nullif(trim(${c}), '')`;

/**
 * Closes `month`: copies who each of its runs (started in it, or calling a model in it) is charged to
 * as things are set up now, replacing any earlier copy. `by`: who closed it, null for the worker.
 * Returns how many runs it froze.
 */
export async function closeMonth(db: AnyDb, month: string, by: string | null, now = new Date()): Promise<number> {
  if (!isMonth(month)) throw new Error(`not a month: ${month}`);
  const { from, to } = bounds(month);
  const started = sql`coalesce(${runs.startedAt}, ${runs.createdAt})`;
  const called = db
    .select({ one: sql`1` })
    .from(modelCalls)
    .where(and(eq(modelCalls.runId, runs.id), gte(modelCalls.createdAt, from), lt(modelCalls.createdAt, to)));
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        runId: runs.id,
        teamId: teams.id,
        teamName: teams.name,
        unitId: unit.id,
        unitName: unit.name,
        costCentre: sql<string | null>`coalesce(${trimmed(teams.costCentre)}, ${trimmed(unit.costCentre)})`,
      })
      .from(runs)
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .leftJoin(teams, eq(teams.id, billedTeam))
      .leftJoin(unit, eq(teams.unitId, unit.id))
      .where(or(and(gte(started, from), lt(started, to)), exists(called)));
    await tx.delete(chargebackRuns).where(eq(chargebackRuns.month, month));
    for (let i = 0; i < rows.length; i += 1000) await tx.insert(chargebackRuns).values(rows.slice(i, i + 1000).map((r) => ({ month, ...r })));
    await tx
      .insert(chargebackMonths)
      .values({ month, closedAt: now, closedBy: by })
      .onConflictDoUpdate({ target: [chargebackMonths.organizationId, chargebackMonths.month], set: { closedAt: now, closedBy: by } });
    return rows.length;
  });
}

/** Reopens a closed month: it reads as things are set up now until it is closed again. False when it wasn't closed. */
export async function reopenMonth(db: AnyDb, month: string, by: string, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(chargebackMonths)
      .set({ closedAt: null, reopenedAt: now, reopenedBy: by })
      .where(and(eq(chargebackMonths.month, month), isNotNull(chargebackMonths.closedAt)))
      .returning({ month: chargebackMonths.month });
    if (!row) return false;
    await tx.delete(chargebackRuns).where(eq(chargebackRuns.month, month));
    return true;
  });
}

/**
 * For the worker on the 1st (and every day after, to catch up): closes the month before `now` unless
 * it was ever closed or reopened. A month someone reopened stays open until they close it again.
 * Returns the month it closed, or null.
 */
export async function closeEndedMonth(db: AnyDb, now = new Date()): Promise<string | null> {
  const month = monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  if (await monthState(db, month)) return null;
  await closeMonth(db, month, null, now);
  return month;
}

/** Which of `months` are closed. */
export async function closedMonths(db: AnyDb, months: readonly string[]): Promise<Set<string>> {
  if (!months.length) return new Set();
  const rows = await db
    .select({ month: chargebackMonths.month })
    .from(chargebackMonths)
    .where(and(inArray(chargebackMonths.month, [...months]), isNotNull(chargebackMonths.closedAt)));
  return new Set(rows.map((r) => r.month));
}
