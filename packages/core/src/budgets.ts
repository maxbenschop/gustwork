/**
 * Monthly spend budgets (#16). Pure functions: spend comes from the model
 * gateway's `model_calls` (its cost estimates), and both the web app and the
 * worker ask these functions what may happen next.
 *
 * - Budgets are monthly (UTC calendar months) and scoped to the whole org, one
 *   team (the team the run is billed to), one model provider, one person (the
 *   runs they started, in every workspace) or one business unit (every team in
 *   it) (gustwork#224).
 * - A budget counts model spend, or model spend and sandbox time
 *   (`includesSandbox`): the sandbox hours of the runs that started this
 *   month, at each run's hourly rate. Sandbox time is added as each run
 *   attempt ends.
 * - A budget either only alerts, or also blocks at 100%.
 * - A blocking org, team, person or unit budget stops new sessions and
 *   hand-offs; runs in progress finish their current step (docs/decisions.md
 *   #4). As a backstop the gateway refuses further model calls once spend
 *   passes `HARD_STOP` (105%), so a long run can't run a budget far over.
 * - A blocking provider budget works as it did before #16: the gateway skips
 *   that provider at 100%, falling back to the next configured model.
 * - When several budgets apply, the strictest wins and the message names it.
 * - A model without a price has no cost to count, which isn't the same as a cost
 *   of 0 (gustwork#398). A budget that stops work refuses it, since it could
 *   never stop it; one that only alerts lets it run and says what it left out.
 */

import type { Decision } from "./permissions";

export const BUDGET_SCOPES = ["org", "team", "provider", "person", "unit"] as const;
export type BudgetScope = (typeof BUDGET_SCOPES)[number];
export const ALERT_LEVELS = [50, 80, 100] as const;

export interface Budget {
  id: string;
  scope: BudgetScope;
  /** The team, provider, person (user) or business unit id; null for the org. */
  scopeId: string | null;
  /** The org, team, provider, person or unit name, for messages. */
  name: string;
  amountUsd: number;
  /** True: sandbox time counts toward it, not only model spend. Never for a provider budget. */
  includesSandbox?: boolean;
  /** Percentages that send an alert, e.g. [80, 100]. */
  alertAt: readonly number[];
  /** True: blocks new work at 100%. False: alerts only. */
  blocks: boolean;
}

export interface BudgetWithSpend extends Budget {
  /** What counts toward the budget: model spend, plus sandbox cost when it includes sandbox time. */
  spentUsd: number;
  /** Of that: sandbox cost. 0 when the budget counts model spend only. */
  sandboxUsd?: number;
  /** The models with calls this month that aren't in `spentUsd`, because they were made without a price. */
  uncounted?: readonly { model: string; calls: number }[];
}

/** What a new run would be billed to. */
export interface RunScope {
  teamId: string | null;
  providerId: string | null;
  /** Who starts it: their person budget applies. */
  userId?: string | null;
  /** The business unit of `teamId`'s team: its unit budget applies. */
  unitId?: string | null;
}

/** The gateway stops a run's model calls once a blocking org, team, person or unit budget reaches this share (the issue's "under 5% over"). */
export const HARD_STOP = 1.05;

export function appliesTo(b: Budget, run: RunScope): boolean {
  if (b.scope === "org") return true;
  if (b.scopeId === null) return false;
  switch (b.scope) {
    case "team":
      return b.scopeId === run.teamId;
    case "provider":
      return b.scopeId === run.providerId;
    case "person":
      return b.scopeId === (run.userId ?? null);
    case "unit":
      return b.scopeId === (run.unitId ?? null);
  }
}

/** Budgets that pause new work when used up: every scope but a provider's, which falls back instead. */
const pausesWork = (b: Budget) => b.blocks && b.scope !== "provider";

/** Whole percent used, rounded down so "100%" means the budget really is used up. */
export const percentUsed = (b: BudgetWithSpend) => (b.amountUsd <= 0 ? 100 : Math.floor((b.spentUsd / b.amountUsd) * 100));
export const exhausted = (b: BudgetWithSpend) => b.spentUsd >= b.amountUsd;

// ── Months ─────────────────────────────────────────────────────────────────

export const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
export const nextMonthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
/** "2026-12": identifies the month an alert was sent for. */
export const monthKey = (now: Date) => monthStart(now).toISOString().slice(0, 7);
const monthName = (d: Date) => d.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
const shortDate = (d: Date) => d.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export const FORECAST_AFTER_DAYS = 3;

/** Straight-line forecast for the whole month from spend so far. Null in the first days, when it would be noise. */
export function forecastUsd(spentUsd: number, now: Date): number | null {
  const start = monthStart(now).getTime();
  const length = nextMonthStart(now).getTime() - start;
  const elapsed = now.getTime() - start;
  if (elapsed < FORECAST_AFTER_DAYS * 86_400_000) return null;
  return (spentUsd * length) / elapsed;
}

/** What a run's sandbox time cost, in USD, at the hourly rate copied onto the run. Null when there is no rate. */
export function sandboxCostUsd(ms: number, hourlyRateUsd: number | null | undefined): number | null {
  if (hourlyRateUsd === null || hourlyRateUsd === undefined) return null;
  return (Math.max(0, ms) / 3_600_000) * hourlyRateUsd;
}

// ── Messages ───────────────────────────────────────────────────────────────

/** The most whole dollars a budget or a cap per run can be: both are stored in a Postgres `integer`. */
export const MAX_BUDGET_USD = 2_147_483_647;

export function formatUsd(n: number): string {
  const opts = n !== 0 && Math.abs(n) < 10 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 };
  return `$${n.toLocaleString("en-US", opts)}`;
}

const subject = (b: Budget) => (b.scope === "provider" ? `Spend on ${b.name}` : b.name);
const has = (b: Budget) => (b.scope === "provider" ? "has reached" : "has used");
const its = (b: Budget) => (b.scope === "person" ? "their" : "its");

/** "12 calls without a price (qwen3-coder)": what a budget's spend leaves out this month. Null when that is nothing. */
export function uncountedCalls(b: Pick<BudgetWithSpend, "uncounted">): string | null {
  const calls = (b.uncounted ?? []).reduce((n, u) => n + u.calls, 0);
  return calls ? `${calls.toLocaleString("en-US")} ${calls === 1 ? "call" : "calls"} without a price (${b.uncounted!.map((u) => u.model).join(", ")})` : null;
}

/** "Payments has used 84% of its $2,000 December budget." A person's: "Pat Lee has used 84% of their $200 December budget." */
export function budgetMessage(b: BudgetWithSpend, now: Date): string {
  const without = uncountedCalls(b);
  return `${subject(b)} ${has(b)} ${percentUsed(b)}% of ${its(b)} ${formatUsd(b.amountUsd)} ${monthName(now)} budget${without ? `, not counting ${without}` : ""}.`;
}

/** Why `limit`, an amount in dollars that stops work, refuses a model that nobody knows the price of. */
export const noPriceReason = (model: string, limit: string) =>
  `${model} has no price, so ${limit} can't count it or stop it. Pick another model, or ask an admin to set its price under Admin → Models → Routing.`;

/**
 * Why `model`, which has no price (`priceFor` in @gustwork/gateway), can't be used by `run`: a budget that
 * stops work applies, and it would see none of the calls. A provider's budget counts too, for as far as
 * `run` names the provider. Undefined when no such budget applies.
 */
export function unpricedProblem(model: string, budgets: readonly Budget[], run: RunScope): string | undefined {
  const b = budgets.find((b) => b.blocks && appliesTo(b, run));
  return b && noPriceReason(model, `the ${formatUsd(b.amountUsd)} budget of ${b.name}`);
}

/**
 * May new work billed to `run` start? Refused when a blocking org, team,
 * person or unit budget that applies is used up; the reason names the strictest one.
 * Provider budgets don't refuse new work: the gateway falls back to another
 * model instead (see the header).
 */
export function checkBudgets(budgets: readonly BudgetWithSpend[], run: RunScope, now: Date): Decision & { budget?: BudgetWithSpend } {
  const over = budgets.filter((b) => pausesWork(b) && appliesTo(b, run) && exhausted(b)).sort((a, b) => percentUsed(b) - percentUsed(a));
  const strictest = over[0];
  if (!strictest) return { allowed: true, reason: "Within budget" };
  return {
    allowed: false,
    budget: strictest,
    reason: `${budgetMessage(strictest, now)} New sessions and hand-offs are paused until ${shortDate(nextMonthStart(now))}.`,
  };
}

/**
 * For the gateway: why a run in progress must stop calling models, or
 * undefined. Only blocking org, team, person and unit budgets past `HARD_STOP`.
 */
export function hardStop(budgets: readonly BudgetWithSpend[], run: RunScope, now: Date): string | undefined {
  const over = budgets
    .filter((b) => pausesWork(b) && appliesTo(b, run) && b.spentUsd >= b.amountUsd * HARD_STOP)
    .sort((a, b) => percentUsed(b) - percentUsed(a))[0];
  return over ? `${budgetMessage(over, now)} The run was stopped so it can't spend more.` : undefined;
}

/** Budgets that apply to `run` and are past their first alert level, most used first. For the banner. */
export function budgetWarnings(budgets: readonly BudgetWithSpend[], run: RunScope): BudgetWithSpend[] {
  return budgets
    .filter((b) => appliesTo(b, run) && b.alertAt.length > 0 && percentUsed(b) >= Math.min(...b.alertAt))
    .sort((a, b) => percentUsed(b) - percentUsed(a));
}

/**
 * Every alert level spend has reached. The caller records which were sent,
 * so each fires once a month. Comparing with spend before this report instead
 * would miss a level two runs cross together, or one passed before the
 * budget existed.
 */
export function reachedAlerts(b: BudgetWithSpend): number[] {
  if (b.amountUsd <= 0) return [...b.alertAt];
  return b.alertAt.filter((pct) => b.spentUsd >= (b.amountUsd * pct) / 100);
}

/** "$4 to $9": the middle half of what recent comparable runs cost. Null with fewer than 3 priced runs. */
export function estimateRange(costs: readonly number[]): { low: number; high: number; runs: number } | null {
  const sorted = costs.filter((c) => c > 0).sort((a, b) => a - b);
  if (sorted.length < 3) return null;
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))]!;
  return { low: at(0.25), high: at(0.75), runs: sorted.length };
}
