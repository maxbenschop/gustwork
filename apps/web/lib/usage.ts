import "server-only";
import { costCentreFor } from "@gustwork/core";
import { billedTeam, businessUnits, chargebackSnapshot, modelCalls, monthOf, runs, stackItems, teams, users, workspaces } from "@gustwork/db";
import { and, eq, gt, gte, inArray, lt, or, sql, sum } from "drizzle-orm";
import { db } from "./db";
import type { PhaseUsage, UsageCalls, UsageRun } from "./usage-report";

/** "$0.42", "$1,204". Below a cent shows "<$0.01" so small runs don't read as free. */
export function usd(n: number): string {
  if (n > 0 && n < 0.01) return "<$0.01";
  return n.toLocaleString("en", { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 0 : 2 });
}

/** "950", "12.4k", "3.1M". */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Totals of a run's model calls, from the gateway's audit log. */
export async function runUsage(runId: string) {
  const [row] = await db
    .select({
      calls: sql<number>`count(*) filter (where ${modelCalls.attempt} > 0)`.mapWith(Number),
      refused: sql<number>`count(*) filter (where ${modelCalls.attempt} = 0)`.mapWith(Number),
      fallbacks: sql<number>`count(*) filter (where ${modelCalls.fallback})`.mapWith(Number),
      input: sum(modelCalls.inputTokens).mapWith(Number),
      output: sum(modelCalls.outputTokens).mapWith(Number),
      cacheRead: sum(modelCalls.cacheReadTokens).mapWith(Number),
      cacheWrite: sum(modelCalls.cacheWriteTokens).mapWith(Number),
      costUsd: sum(modelCalls.costUsd).mapWith(Number),
      unpriced: sql<number>`count(*) filter (where ${modelCalls.costUsd} is null and ${modelCalls.status} between 200 and 299)`.mapWith(Number),
    })
    .from(modelCalls)
    .where(eq(modelCalls.runId, runId));
  return {
    calls: row?.calls ?? 0,
    refused: row?.refused ?? 0,
    fallbacks: row?.fallbacks ?? 0,
    input: row?.input ?? 0,
    output: row?.output ?? 0,
    cacheRead: row?.cacheRead ?? 0,
    cacheWrite: row?.cacheWrite ?? 0,
    costUsd: row?.costUsd ?? 0,
    unpriced: row?.unpriced ?? 0,
  };
}

/** A run's model calls per phase and model, in the order the phases started: its cost breakdown. */
export async function runPhases(runId: string): Promise<PhaseUsage[]> {
  return db
    .select({
      phase: modelCalls.phase,
      model: modelCalls.model,
      calls: sql<number>`count(*) filter (where ${modelCalls.attempt} > 0)`.mapWith(Number),
      input: sql<number>`coalesce(sum(${modelCalls.inputTokens}), 0)`.mapWith(Number),
      output: sql<number>`coalesce(sum(${modelCalls.outputTokens}), 0)`.mapWith(Number),
      cacheRead: sql<number>`coalesce(sum(${modelCalls.cacheReadTokens}), 0)`.mapWith(Number),
      cacheWrite: sql<number>`coalesce(sum(${modelCalls.cacheWriteTokens}), 0)`.mapWith(Number),
      costUsd: sql<number>`coalesce(sum(${modelCalls.costUsd}), 0)`.mapWith(Number),
      unpriced: sql<number>`count(*) filter (where ${modelCalls.costUsd} is null and ${modelCalls.status} between 200 and 299)`.mapWith(Number),
    })
    .from(modelCalls)
    .where(and(eq(modelCalls.runId, runId), gt(modelCalls.attempt, 0)))
    .groupBy(modelCalls.phase, modelCalls.model)
    .orderBy(sql`min(${modelCalls.id})`);
}

/** Whether [from, to) is exactly one calendar month (UTC). */
const isWholeMonth = (from: Date, to: Date) => from.getUTCDate() === 1 && from.getTime() % 86_400_000 === 0 && to.getTime() === Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1);

/**
 * Everything the Usage page needs for [from, to): gateway calls per run and model,
 * and the runs behind them plus the runs that started in the period. For a closed month
 * (gustwork#224) each run's team, business unit and cost centre are those frozen when it
 * closed; `closed` says so.
 */
export async function usageForPeriod(from: Date, to: Date): Promise<{ runs: UsageRun[]; calls: UsageCalls[]; closed: boolean }> {
  const calls = await db
    .select({
      runId: modelCalls.runId,
      model: modelCalls.model,
      costUsd: sql<number>`coalesce(sum(${modelCalls.costUsd}), 0)`.mapWith(Number),
      tokens: sql<number>`coalesce(sum(${modelCalls.inputTokens} + ${modelCalls.outputTokens} + ${modelCalls.cacheReadTokens} + ${modelCalls.cacheWriteTokens}), 0)`.mapWith(Number),
      unpriced: sql<number>`count(*) filter (where ${modelCalls.costUsd} is null and ${modelCalls.status} between 200 and 299)`.mapWith(Number),
    })
    .from(modelCalls)
    .where(and(gte(modelCalls.createdAt, from), lt(modelCalls.createdAt, to)))
    .groupBy(modelCalls.runId, modelCalls.model);
  const started = sql<Date>`coalesce(${runs.startedAt}, ${runs.createdAt})`;
  const inPeriod = and(gte(started, from), lt(started, to))!;
  const withCalls = [...new Set(calls.flatMap((c) => (c.runId ? [c.runId] : [])))];
  // Every pull request counts once, for the first run that had it: a stack is one per step, and a run
  // that continues or fixes an earlier one carries the same pull requests.
  const opened = db.$with("opened").as(
    db
      .select({ runId: sql<string>`run_id`.as("opened_run_id"), prs: sql<number>`count(*)`.as("opened_prs") })
      .from(
        sql`(select distinct on (pr_url) pr_url, run_id from (
          select ${runs.prUrl} as pr_url, ${runs.id} as run_id, ${runs.createdAt} as at from ${runs} where ${runs.prUrl} is not null
          union all
          select ${stackItems.prUrl}, ${runs.id}, ${runs.createdAt} from ${stackItems} join ${runs} on ${runs.id} = ${stackItems.runId} where ${stackItems.prUrl} is not null
        ) every_pr order by pr_url, at, run_id) first_run`,
      )
      .groupBy(sql`run_id`),
  );
  const rows = await db
    .with(opened)
    .select({
      id: runs.id,
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      teamId: teams.id,
      teamName: teams.name,
      teamCostCentre: teams.costCentre,
      unitId: businessUnits.id,
      unitName: businessUnits.name,
      unitCostCentre: businessUnits.costCentre,
      personId: users.id,
      personName: users.name,
      blueprint: runs.blueprint,
      model: runs.model,
      status: runs.status,
      prs: sql<number>`coalesce(${opened.prs}, 0)`.mapWith(Number),
      sandboxMs: runs.sandboxMs,
      sandboxRateUsd: runs.sandboxRateUsd,
      startedInPeriod: sql<boolean>`${inPeriod}`,
    })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    // The team the run is billed to: its guest team when it was started through one (gustwork#221).
    .leftJoin(teams, eq(teams.id, billedTeam))
    .leftJoin(businessUnits, eq(teams.unitId, businessUnits.id))
    .leftJoin(users, eq(runs.createdBy, users.id))
    .leftJoin(opened, eq(opened.runId, runs.id))
    .where(withCalls.length ? or(inPeriod, inArray(runs.id, withCalls)) : inPeriod);
  const frozen = isWholeMonth(from, to) ? await chargebackSnapshot(db, monthOf(from)) : null;
  return {
    calls,
    closed: frozen !== null,
    runs: rows.map((r) => ({
      id: r.id,
      workspace: { id: r.workspaceId, name: r.workspaceName },
      team: r.teamId ? { id: r.teamId, name: r.teamName ?? "" } : null,
      unit: r.unitId ? { id: r.unitId, name: r.unitName ?? "" } : null,
      // Open months: charged as the team and its unit are set up now, the way spend follows a workspace's current team.
      costCentre: costCentreFor({ costCentre: r.teamCostCentre }, { costCentre: r.unitCostCentre }),
      // Closed months: as they were when the month closed.
      ...frozen?.get(r.id),
      person: r.personId ? { id: r.personId, name: r.personName ?? "" } : null,
      blueprint: r.blueprint,
      model: r.model,
      status: r.status,
      prs: r.prs,
      sandboxMs: r.sandboxMs,
      sandboxRateUsd: r.sandboxRateUsd,
      startedInPeriod: !!r.startedInPeriod,
    })),
  };
}
