import { monthStart, type Budget, type BudgetWithSpend, type OrgPolicy, type RepoRule, type TeamAccess } from "@gustwork/core";
import { and, asc, eq, gt, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { budgets, businessUnits, CURRENT_ORGANIZATION, modelCalls, organizations, providers, repositoryOwners, runs, teams, users, workspaces } from "./schema";

/*
 * Loaders shared by the web app and the worker for the pure checks in
 * @gustwork/core (access.ts, budgets.ts). One organization per install.
 *
 * Spend is the model gateway's own estimate (`model_calls.cost_usd`), so every
 * call counts, streamed or not, even from an agent that was killed. A run is
 * billed to the team that owns its workspace, or to the guest team it was started through
 * (`runs.team_id`, gustwork#221): `billedTeam`.
 */

/** The team a run's spend counts toward: its guest team, else its workspace's team. */
export const billedTeam = sql<string | null>`coalesce(${runs.teamId}, ${workspaces.teamId})`;

type AnyDb = NodePgDatabase<any>;

/** Every team with its access lists. */
export async function loadTeamAccess(db: AnyDb): Promise<TeamAccess[]> {
  return db
    .select({ id: teams.id, name: teams.name, access: teams.access, unitId: teams.unitId, unitAccess: businessUnits.access })
    .from(teams)
    .leftJoin(businessUnits, eq(teams.unitId, businessUnits.id))
    .orderBy(asc(teams.name));
}

/** Which business unit owns which repositories (@gustwork/core repos.ts, gustwork#186). */
export async function loadRepoRules(db: AnyDb): Promise<RepoRule[]> {
  return db.select({ pattern: repositoryOwners.pattern, unitId: repositoryOwners.unitId }).from(repositoryOwners).orderBy(asc(repositoryOwners.pattern));
}

/** The scoped organization's policy: the rules business units can't override (@gustwork/core org-policy.ts). */
export async function loadOrgPolicy(db: AnyDb): Promise<OrgPolicy> {
  const [org] = await db.select({ policy: organizations.policy }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
  return org?.policy ?? {};
}

export interface SpendRow {
  /** The team the run is billed to (`billedTeam`); null for workspaces without a team and calls without a run. */
  teamId: string | null;
  /** That team's business unit, as things are set up now. */
  unitId: string | null;
  /** Who started the run. */
  userId: string | null;
  providerId: string | null;
  model: string;
  costUsd: number;
  /** Calls that aren't in `costUsd`, because the model had no price when they were made (gustwork#398). */
  unpriced: number;
  runs: number;
}

/** The team a run is billed to, joined as `billed` for its business unit. */
const billed = alias(teams, "billed");

/** Gateway spend from `since` (until `until`, if given), grouped by team, unit, person, provider and model. */
export async function spendSince(db: AnyDb, since: Date, until?: Date): Promise<SpendRow[]> {
  return db
    .select({
      teamId: billedTeam,
      unitId: billed.unitId,
      userId: runs.createdBy,
      providerId: modelCalls.providerId,
      model: modelCalls.model,
      costUsd: sql<number>`coalesce(sum(${modelCalls.costUsd}), 0)`.mapWith(Number),
      unpriced: sql<number>`count(*) filter (where ${modelCalls.costUsd} is null and ${modelCalls.status} between 200 and 299)`.mapWith(Number),
      runs: sql<number>`count(distinct ${modelCalls.runId})`.mapWith(Number),
    })
    .from(modelCalls)
    .leftJoin(runs, eq(modelCalls.runId, runs.id))
    .leftJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(billed, eq(billed.id, billedTeam))
    .where(and(gte(modelCalls.createdAt, since), until ? lt(modelCalls.createdAt, until) : undefined))
    .groupBy(billedTeam, billed.unitId, runs.createdBy, modelCalls.providerId, modelCalls.model);
}

export interface SandboxSpendRow {
  teamId: string | null;
  unitId: string | null;
  userId: string | null;
  /** Sandbox time at each run's hourly rate; runs without a rate count as $0. */
  costUsd: number;
}

/**
 * Sandbox cost of the runs that started from `since` (until `until`, if given), grouped by team,
 * unit and person: the same sandbox time, in the same month, as the Usage page shows (sandbox time
 * counts in the month the run started, and is added as each attempt ends).
 */
export async function sandboxSpendSince(db: AnyDb, since: Date, until?: Date): Promise<SandboxSpendRow[]> {
  const started = sql<Date>`coalesce(${runs.startedAt}, ${runs.createdAt})`;
  return db
    .select({
      teamId: billedTeam,
      unitId: billed.unitId,
      userId: runs.createdBy,
      costUsd: sql<number>`coalesce(sum(${runs.sandboxMs}::double precision / 3600000 * ${runs.sandboxRateUsd}), 0)`.mapWith(Number),
    })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .leftJoin(billed, eq(billed.id, billedTeam))
    .where(and(gte(started, since), until ? lt(started, until) : undefined, gt(runs.sandboxMs, 0), isNotNull(runs.sandboxRateUsd)))
    .groupBy(billedTeam, billed.unitId, runs.createdBy);
}

/**
 * Spend per UTC day from `since` (until `until`, if given), as { day: "2026-12-01", costUsd }. Days without calls are left out.
 * With `runIds`, only the calls of those runs count: a business unit's admin, whose runs are picked by the
 * unit each run is charged to, frozen for a closed month (docs/business-units.md, gustwork#224).
 */
export async function dailySpend(db: AnyDb, since: Date, until?: Date, runIds?: readonly string[]): Promise<{ day: string; costUsd: number }[]> {
  if (runIds && runIds.length === 0) return [];
  const day = sql<string>`to_char(${modelCalls.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const inPeriod = and(gte(modelCalls.createdAt, since), until ? lt(modelCalls.createdAt, until) : undefined);
  const costUsd = sql<number>`coalesce(sum(${modelCalls.costUsd}), 0)`.mapWith(Number);
  return db
    .select({ day, costUsd })
    .from(modelCalls)
    .where(and(inPeriod, runIds ? inArray(modelCalls.runId, [...runIds]) : undefined))
    .groupBy(day)
    .orderBy(day);
}

/** Whether a spend row is the budget's. A provider budget only sees model calls (rows with a provider). */
function counts(b: Pick<Budget, "scope" | "scopeId">, r: { teamId: string | null; unitId: string | null; userId: string | null; providerId?: string | null }): boolean {
  switch (b.scope) {
    case "org":
      return true;
    case "team":
      return r.teamId === b.scopeId;
    case "provider":
      return r.providerId !== undefined && r.providerId === b.scopeId;
    case "person":
      return r.userId === b.scopeId;
    case "unit":
      return r.unitId === b.scopeId;
  }
}

/**
 * What a budget has spent, given spend rows for its month: model spend, plus sandbox cost when it counts
 * sandbox time. And the calls it couldn't count, by model, most first.
 */
export function spentFor(
  b: Pick<Budget, "scope" | "scopeId" | "includesSandbox">,
  rows: readonly SpendRow[],
  sandbox: readonly SandboxSpendRow[] = [],
): Required<Pick<BudgetWithSpend, "spentUsd" | "sandboxUsd" | "uncounted">> {
  const mine = rows.filter((r) => counts(b, r));
  const model = mine.reduce((sum, r) => sum + r.costUsd, 0);
  const sandboxUsd = b.includesSandbox && b.scope !== "provider" ? sandbox.filter((r) => counts(b, r)).reduce((sum, r) => sum + r.costUsd, 0) : 0;
  const unpriced = new Map<string, number>();
  for (const r of mine) if (r.unpriced) unpriced.set(r.model, (unpriced.get(r.model) ?? 0) + r.unpriced);
  const uncounted = [...unpriced].map(([model, calls]) => ({ model, calls })).sort((a, b) => b.calls - a.calls);
  return { spentUsd: model + sandboxUsd, sandboxUsd, uncounted };
}

export type BudgetRow = typeof budgets.$inferSelect;

/** Every budget with this month's spend, named for messages. */
export async function budgetsWithSpend(db: AnyDb, now = new Date()): Promise<(BudgetWithSpend & { row: BudgetRow })[]> {
  const [rows, spend, sandbox, [org]] = await Promise.all([
    db
      .select({ b: budgets, team: teams.name, provider: providers.name, person: users.name, unit: businessUnits.name })
      .from(budgets)
      .leftJoin(teams, eq(budgets.teamId, teams.id))
      .leftJoin(providers, eq(budgets.providerId, providers.id))
      .leftJoin(users, eq(budgets.userId, users.id))
      .leftJoin(businessUnits, eq(budgets.unitId, businessUnits.id))
      .orderBy(asc(budgets.createdAt)),
    spendSince(db, monthStart(now)),
    sandboxSpendSince(db, monthStart(now)),
    // The organization `db` is scoped to.
    db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION)),
  ]);
  return rows.map(({ b, team, provider, person, unit }) => {
    const budget: Budget = {
      id: b.id,
      scope: b.scope,
      scopeId: budgetScopeId(b),
      name:
        b.scope === "team"
          ? (team ?? "Deleted team")
          : b.scope === "provider"
            ? (provider ?? "Deleted provider")
            : b.scope === "person"
              ? (person ?? "Removed person")
              : b.scope === "unit"
                ? (unit ?? "Deleted business unit")
                : (org?.name ?? "The organization"),
      amountUsd: b.amountUsd,
      includesSandbox: b.includesSandbox,
      alertAt: b.alertAt,
      blocks: b.blocks,
    };
    return { ...budget, ...spentFor(budget, spend, sandbox), row: b };
  });
}

/** The id a budget row's scope names: its team, provider, person or unit; null for the org. */
export function budgetScopeId(b: Pick<BudgetRow, "scope" | "teamId" | "providerId" | "userId" | "unitId">): string | null {
  switch (b.scope) {
    case "team":
      return b.teamId;
    case "provider":
      return b.providerId;
    case "person":
      return b.userId;
    case "unit":
      return b.unitId;
    default:
      return null;
  }
}
