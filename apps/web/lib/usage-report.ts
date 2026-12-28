/**
 * Pure helpers for the Usage page, its CSV export and the run page's cost breakdown.
 * Model spend always comes from the gateway's log (`model_calls`), the same rows
 * budgets count, so every page shows the same numbers. No database access here:
 * tested in usage-report.test.ts.
 */
import { sandboxCostUsd } from "@gustwork/core";
import { csvCell } from "./csv";

export const GROUPS = [
  { key: "teams", label: "Team" },
  { key: "costCentres", label: "Cost centre" },
  { key: "units", label: "Business unit" },
  { key: "workspaces", label: "Workspace" },
  { key: "people", label: "Person" },
  { key: "models", label: "Model" },
  { key: "blueprints", label: "Blueprint" },
] as const;
export type GroupKey = (typeof GROUPS)[number]["key"];

/** One run that started in the period, or made model calls in it. */
export interface UsageRun {
  id: string;
  workspace: { id: string; name: string };
  /** The team that owns the workspace: the one budgets charge. */
  team: { id: string; name: string } | null;
  /** The business unit that team is part of, if any. */
  unit?: { id: string; name: string } | null;
  /** What the run is charged to: the team's cost centre, else its unit's (costCentreFor in @gustwork/core). */
  costCentre?: string | null;
  person: { id: string; name: string } | null;
  blueprint: string;
  model: string;
  status: string;
  /** Pull requests this run opened: each one of a stack, and not one an earlier run had already opened. */
  prs: number;
  sandboxMs: number;
  sandboxRateUsd: number | null;
  /** Runs, PRs and sandbox time count in the period the run started; model spend in the period each call was made. */
  startedInPeriod: boolean;
}

/** Gateway calls in the period, summed per run and model. `runId` is null for calls made outside a run. */
export interface UsageCalls {
  runId: string | null;
  model: string;
  costUsd: number;
  tokens: number;
  /** Successful calls to a model without a price: their cost counts as $0. */
  unpriced: number;
}

export interface UsageGroup {
  key: string;
  name: string;
  runs: number;
  prs: number;
  tokens: number;
  modelUsd: number;
  sandboxMs: number;
  sandboxUsd: number;
  /** Sandbox time in runs without an hourly rate. */
  sandboxUnpricedMs: number;
  totalUsd: number;
  failedUsd: number;
  unpriced: number;
}

const empty = (key: string, name: string): UsageGroup => ({
  key,
  name,
  runs: 0,
  prs: 0,
  tokens: 0,
  modelUsd: 0,
  sandboxMs: 0,
  sandboxUsd: 0,
  sandboxUnpricedMs: 0,
  totalUsd: 0,
  failedUsd: 0,
  unpriced: 0,
});

const NO_RUN = { key: "no-run", name: "Outside a run" };
const NO_COST_CENTRE = { key: "none", name: "No cost centre" };

function groupOf(run: UsageRun | undefined, group: GroupKey, callModel?: string): { key: string; name: string } {
  if (group === "models") return { key: callModel ?? run?.model ?? "", name: callModel ?? run?.model ?? "" };
  if (!run) return NO_RUN;
  switch (group) {
    case "teams":
      return run.team ? { key: run.team.id, name: run.team.name } : { key: "none", name: "No team" };
    case "costCentres":
      return run.costCentre ? { key: `cc:${run.costCentre}`, name: run.costCentre } : NO_COST_CENTRE;
    case "units":
      return run.unit ? { key: run.unit.id, name: run.unit.name } : { key: "none", name: "No business unit" };
    case "workspaces":
      return { key: run.workspace.id, name: run.workspace.name };
    case "people":
      return run.person ? { key: run.person.id, name: run.person.name } : { key: "none", name: "Unknown or removed" };
    case "blueprints":
      return { key: run.blueprint, name: run.blueprint };
  }
}

/**
 * Usage per group, most expensive first. A run's own figures (runs, PRs, sandbox)
 * go to its group; for models, to the model the run was started with, while
 * spend goes to the model each call used (a fallback, say).
 */
export function groupUsage(runs: readonly UsageRun[], calls: readonly UsageCalls[], group: GroupKey): UsageGroup[] {
  return groupUsageBy(runs, calls, (run, callModel) => groupOf(run, group, callModel));
}

/** `groupUsage` with the caller's own grouping: `of` names the group of a run, or of a call made outside one (no run). */
function groupUsageBy(runs: readonly UsageRun[], calls: readonly UsageCalls[], of: (run: UsageRun | undefined, callModel?: string) => { key: string; name: string }): UsageGroup[] {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const out = new Map<string, UsageGroup>();
  const at = (g: { key: string; name: string }) => out.get(g.key) ?? out.set(g.key, empty(g.key, g.name)).get(g.key)!;

  for (const r of runs) {
    if (!r.startedInPeriod) continue;
    const g = at(of(r));
    g.runs++;
    g.prs += r.prs;
    g.sandboxMs += r.sandboxMs;
    const cost = sandboxCostUsd(r.sandboxMs, r.sandboxRateUsd);
    if (cost === null) g.sandboxUnpricedMs += r.sandboxMs;
    else {
      g.sandboxUsd += cost;
      if (r.status === "failed") g.failedUsd += cost;
    }
  }
  for (const c of calls) {
    const run = c.runId ? byId.get(c.runId) : undefined;
    const g = at(of(run, c.model));
    g.modelUsd += c.costUsd;
    g.tokens += c.tokens;
    g.unpriced += c.unpriced;
    if (run?.status === "failed") g.failedUsd += c.costUsd;
  }
  for (const g of out.values()) g.totalUsd = g.modelUsd + g.sandboxUsd;
  return [...out.values()].sort((a, b) => b.totalUsd - a.totalUsd || a.name.localeCompare(b.name));
}

/** Every group added up: the key figures. */
export function totalUsage(groups: readonly UsageGroup[]): UsageGroup {
  const t = empty("total", "Total");
  for (const g of groups) {
    for (const k of ["runs", "prs", "tokens", "modelUsd", "sandboxMs", "sandboxUsd", "sandboxUnpricedMs", "totalUsd", "failedUsd", "unpriced"] as const) t[k] += g[k];
  }
  return t;
}

/**
 * One line of the monthly chargeback: what one team spent, with the cost centre finance charges
 * it to. Workspaces without a team, and model calls made outside a run (reviewer evals), each
 * get a line of their own with no cost centre, so the lines add up to everything that was spent.
 */
export interface ChargebackRow extends UsageGroup {
  costCentre: string | null;
  unit: string | null;
  team: string | null;
}

/**
 * The chargeback for a month: `rows` per cost centre, business unit and team, and their `total`.
 * Built from the same runs and calls, by the same sums, as the Usage page: `total` is
 * `totalUsage(groupUsage(runs, calls, "teams"))`, the page's own total, so the two always agree
 * (usage-report.test.ts checks it for every grouping).
 */
export function chargeback(runs: readonly UsageRun[], calls: readonly UsageCalls[]): { rows: ChargebackRow[]; total: UsageGroup } {
  const labels = new Map<string, Pick<ChargebackRow, "costCentre" | "unit" | "team">>();
  const groups = groupUsageBy(runs, calls, (run) => {
    const label = run ? { costCentre: run.costCentre ?? null, unit: run.unit?.name ?? null, team: run.team?.name ?? "No team" } : { costCentre: null, unit: null, team: NO_RUN.name };
    const key = run ? `team:${run.team?.id ?? "none"}` : NO_RUN.key;
    labels.set(key, label);
    return { key, name: label.team };
  });
  const rows = groups.map((g) => ({ ...g, ...labels.get(g.key)! }));
  // By cost centre, then unit, then team; lines without a cost centre last.
  const text = (v: string | null) => v ?? "\uffff";
  rows.sort((a, b) => text(a.costCentre).localeCompare(text(b.costCentre)) || text(a.unit).localeCompare(text(b.unit)) || text(a.team).localeCompare(text(b.team)));
  return { rows, total: totalUsage(groupUsage(runs, calls, "teams")) };
}

/** Total cost divided by the PRs agents opened. Null without PRs. Merges aren't tracked, so opened PRs stand in. */
export const costPerPr = (g: Pick<UsageGroup, "totalUsd" | "prs">) => (g.prs > 0 ? g.totalUsd / g.prs : null);

/** "1.5 h", "12 min", "<1 min", "0 h". */
export function formatHours(ms: number): string {
  if (ms <= 0) return "0 h";
  if (ms < 60_000) return "<1 min";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  const h = ms / 3_600_000;
  return `${h < 10 ? h.toFixed(1).replace(/\.0$/, "") : Math.round(h).toLocaleString("en-US")} h`;
}

/** The months the Usage page offers: this one and the five before, as "2026-12". */
export function recentMonths(now: Date, count = 6): string[] {
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}

/** The month a `?month=` asks for, if it is one of `recentMonths`; else this month. As its first instant (UTC). */
export function parseMonth(raw: string | undefined, now: Date): Date {
  const key = raw && recentMonths(now).includes(raw) ? raw : recentMonths(now)[0]!;
  return new Date(`${key}-01T00:00:00Z`);
}

const dollars = (n: number) => n.toFixed(4);

/** The Usage table as CSV: plain numbers (USD, hours) so a spreadsheet can add them up. */
export function usageCsv(group: GroupKey, rows: readonly UsageGroup[]): string {
  const label = GROUPS.find((g) => g.key === group)!.label;
  const head = [label, "Runs", "PRs opened", "Tokens", "Model spend (USD)", "Sandbox hours", "Sandbox cost (USD)", "Total (USD)", "Cost per PR (USD)", "Spent on failed runs (USD)", "Unpriced model calls"];
  const lines = rows.map((g) => {
    const perPr = costPerPr(g);
    return [
      g.name,
      String(g.runs),
      String(g.prs),
      String(g.tokens),
      dollars(g.modelUsd),
      (g.sandboxMs / 3_600_000).toFixed(3),
      dollars(g.sandboxUsd),
      dollars(g.totalUsd),
      perPr === null ? "" : dollars(perPr),
      dollars(g.failedUsd),
      String(g.unpriced),
    ];
  });
  return [head, ...lines].map((cells) => cells.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** One line of a run's cost breakdown: the calls one part of the run made to one model. */
export interface PhaseUsage {
  phase: string | null;
  model: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpriced: number;
}

/** How a phase reads on the run page: "implement · CI round 1", or "Before the first step". */
export const phaseLabel = (phase: string | null) => phase ?? "Before the first step";

/** A run's model spend and sandbox cost together. `partial` when part of it has no price. */
export function runCost(phases: readonly PhaseUsage[], sandbox: { ms: number; rateUsd: number | null }) {
  const modelUsd = phases.reduce((n, p) => n + p.costUsd, 0);
  const sandboxUsd = sandboxCostUsd(sandbox.ms, sandbox.rateUsd);
  const unpricedCalls = phases.reduce((n, p) => n + p.unpriced, 0);
  return {
    modelUsd,
    sandboxUsd,
    totalUsd: modelUsd + (sandboxUsd ?? 0),
    partial: unpricedCalls > 0 || (sandbox.ms > 0 && sandboxUsd === null),
    unpricedCalls,
  };
}

/**
 * The chargeback as CSV, one line per team and a TOTAL line. Amounts are plain USD with four
 * decimals, like the Usage export; `month` is "2026-12".
 */
export function chargebackCsv(month: string, report: { rows: readonly ChargebackRow[]; total: UsageGroup }): string {
  const head = ["Month", "Cost centre", "Business unit", "Team", "Runs", "Model spend (USD)", "Sandbox hours", "Sandbox cost (USD)", "Total (USD)"];
  const line = (g: UsageGroup, labels: [string, string, string]) => [month, ...labels, String(g.runs), dollars(g.modelUsd), (g.sandboxMs / 3_600_000).toFixed(3), dollars(g.sandboxUsd), dollars(g.totalUsd)];
  const lines = report.rows.map((r) => line(r, [r.costCentre ?? "", r.unit ?? "", r.team ?? ""]));
  return [head, ...lines, line(report.total, ["TOTAL", "", ""])].map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** The chargeback as JSON for `GET /api/v1/chargeback`: the same lines and total, as numbers. */
export function chargebackJson(month: string, report: { rows: readonly ChargebackRow[]; total: UsageGroup }) {
  const figures = (g: UsageGroup) => ({ runs: g.runs, modelUsd: g.modelUsd, sandboxHours: g.sandboxMs / 3_600_000, sandboxUsd: g.sandboxUsd, totalUsd: g.totalUsd });
  return { month, currency: "USD", rows: report.rows.map((r) => ({ costCentre: r.costCentre, businessUnit: r.unit, team: r.team, ...figures(r) })), total: figures(report.total) };
}
