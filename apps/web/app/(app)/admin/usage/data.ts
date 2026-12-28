import "server-only";
import { check, nextMonthStart, type Actor } from "@gustwork/core";
import { dailySpend } from "@gustwork/db";
import { db } from "@/lib/db";
import { usageForPeriod } from "@/lib/usage";
import { chargeback, groupUsage, parseMonth, totalUsage, type GroupKey, type UsageRun } from "@/lib/usage-report";

/** Who is looking: their own runs, their teams, and the teams of the business units they administer. */
type Viewer = { id: string; teams: readonly string[]; adminOf?: readonly string[]; adminTeams?: readonly string[] };

/**
 * Whether a run is in a business unit `me` administers: by the run's unit, which for a closed month
 * is the unit it was charged to then (gustwork#224), so a team moved since shows in its old unit's
 * months and not in its new one's.
 */
const administersRun = (me: Viewer) => (r: UsageRun) => !!r.unit && (me.adminOf ?? []).includes(r.unit.id);

/**
 * Whose usage the Usage page and its export show someone: the organization's with View usage; only
 * their business units' for a unit's admin whose role lacks it (docs/business-units.md); nothing otherwise.
 */
export type UsageScope = "organization" | "units";
export function usageScope(me: Actor): UsageScope | null {
  if (check(me, "view_usage").allowed) return "organization";
  return (me.adminOf ?? []).length ? "units" : null;
}

/**
 * The Usage page's breakdown for one month, shared with its CSV export so both
 * show the same rows. With the "organization" scope, `total` is the whole
 * organization (the key figures, which everyone with View usage sees) and
 * `rows` are what this person may see broken down: everything with Manage
 * budgets, else the runs in their teams' workspaces and their own runs (only
 * their own, broken down by person); a business unit's admin also sees every
 * run in the unit's teams' workspaces. With the "units" scope, `total` and
 * `rows` both cover only the runs in the workspaces of the teams of the units
 * they administer: nothing of the organization's or of another unit's.
 */
export async function loadBreakdown(o: { month?: string; group: GroupKey; me: Viewer; everyone: boolean; scope?: UsageScope; now?: Date }) {
  const now = o.now ?? new Date();
  const from = parseMonth(o.month, now);
  const to = nextMonthStart(from);
  const { runs, calls, closed } = await usageForPeriod(from, to);
  const administers = administersRun(o.me);
  if (o.scope === "units") {
    const shown = runs.filter(administers);
    const ids = new Set(shown.map((r) => r.id));
    const theirs = calls.filter((c) => c.runId !== null && ids.has(c.runId));
    return { from, to, closed, runIds: [...ids], total: totalUsage(groupUsage(shown, theirs, "teams")), rows: groupUsage(shown, theirs, o.group) };
  }
  // What one person spent is theirs and their managers' to see, not their teammates' (an open question in HALL-23).
  const visible = (r: UsageRun) =>
    o.everyone || r.person?.id === o.me.id || administers(r) || (o.group !== "people" && r.team !== null && o.me.teams.includes(r.team.id));
  const shown = runs.filter(visible);
  const ids = new Set(shown.map((r) => r.id));
  return {
    from,
    to,
    closed,
    runIds: undefined,
    total: totalUsage(groupUsage(runs, calls, "teams")),
    rows: groupUsage(
      shown,
      calls.filter((c) => (c.runId ? ids.has(c.runId) : o.everyone)),
      o.group,
    ),
  };
}

/**
 * Model spend per day for the Usage page's chart: the organization's, or (`runIds`, from `loadBreakdown`
 * with the "units" scope) only the runs of the administered units, so the chart matches the figures above it,
 * a closed month's included.
 */
export function loadDailySpend(o: { from: Date; to: Date; runIds?: readonly string[] }) {
  return dailySpend(db, o.from, o.to, o.runIds);
}

/**
 * The budgets someone sees on the Usage page. With Manage budgets: all. With View usage: the
 * organization's, the business units', their teams', and those of providers they may see. A unit's
 * admin without View usage: only their units', their units' teams' and those of providers their
 * units own, never the organization's. A person's budget: only theirs, and with Manage budgets
 * everyone's (what one person spent is theirs and their managers' to see).
 */
export function budgetsFor<B extends { scope: string; scopeId: string | null }>(
  budgets: readonly B[],
  o: { me: Viewer; scope: UsageScope; everyone: boolean; providerUnit: ReadonlyMap<string, string | null>; seesUnit: (unitId: string | null) => boolean },
): B[] {
  if (o.everyone && o.scope === "organization") return [...budgets];
  const adminTeams = o.me.adminTeams ?? [];
  const adminOf = o.me.adminOf ?? [];
  return budgets.filter((b) => {
    const id = b.scopeId ?? "";
    if (b.scope === "person") return id === o.me.id;
    if (o.scope === "units") {
      if (b.scope === "team") return adminTeams.includes(id);
      if (b.scope === "unit") return adminOf.includes(id);
      const unit = b.scope === "provider" ? (o.providerUnit.get(id) ?? null) : null;
      return unit !== null && adminOf.includes(unit);
    }
    if (b.scope === "team") return o.me.teams.includes(id) || adminTeams.includes(id);
    return b.scope === "provider" ? o.seesUnit(o.providerUnit.get(id) ?? null) : true;
  });
}

/** Whose spend a chargeback covers: the whole organization, the business units someone administers, or nothing. */
export function chargebackScope(me: Actor): "organization" | "units" | null {
  if (check(me, "view_usage").allowed && check(me, "manage_budgets").allowed) return "organization";
  return (me.adminOf ?? []).length ? "units" : null;
}

/**
 * The monthly chargeback (docs/business-units.md), for the CSV export and the API. A closed month
 * reads from what was frozen when it closed (gustwork#224). With Manage budgets it covers the organization, and its total is the Usage page's total for the month. A
 * business unit's admin gets their units' teams only, with the total of those lines.
 */
export async function loadChargeback(o: { month?: string; me: Viewer; scope: "organization" | "units"; now?: Date }) {
  const now = o.now ?? new Date();
  const from = parseMonth(o.month, now);
  const { runs, calls, closed } = await usageForPeriod(from, nextMonthStart(from));
  const everything = o.scope === "organization";
  const shown = everything ? runs : runs.filter(administersRun(o.me));
  const ids = new Set(shown.map((r) => r.id));
  return {
    from,
    closed,
    month: from.toISOString().slice(0, 7),
    ...chargeback(
      shown,
      calls.filter((c) => (c.runId ? ids.has(c.runId) : everything)),
    ),
  };
}
