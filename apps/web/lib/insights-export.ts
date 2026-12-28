/**
 * Insights as CSV and JSON (the page's "Export CSV" and GET /api/v1/insights). Pure: tested in
 * insights-export.test.ts. Durations are hours and money is USD, as plain numbers, so a
 * spreadsheet can work with them; a figure with no data is empty (CSV) or null (JSON).
 */
import { codeHostTerms, type CodeHostKind, type Duration, type FollowUp, type FollowUpReason, type InsightPr, type InsightsReport } from "@gustwork/core";
import { csvCell } from "./csv";

const hours = (d: Duration | null, k: "medianMs" | "p75Ms") => (d ? Number((d[k] / 3_600_000).toFixed(2)) : null);
const round = (n: number | null, digits = 4) => (n === null ? null : Number(n.toFixed(digits)));

/** One report's figures, flat, in the order the CSV columns use. */
export function figures(r: InsightsReport) {
  return {
    runsStarted: r.runsStarted,
    prsOpened: r.prsOpened,
    prsMerged: r.prsMerged,
    prsClosedWithoutMerge: r.prsClosedUnmerged,
    mergeRate: round(r.mergeRate),
    handoffToPrMedianHours: hours(r.handoffToPr, "medianMs"),
    handoffToPrP75Hours: hours(r.handoffToPr, "p75Ms"),
    prToFirstReviewMedianHours: hours(r.prToFirstReview, "medianMs"),
    prToFirstReviewP75Hours: hours(r.prToFirstReview, "p75Ms"),
    prToMergeMedianHours: hours(r.prToMerge, "medianMs"),
    prToMergeP75Hours: hours(r.prToMerge, "p75Ms"),
    reviewSlaBreaches: r.slaBreaches,
    ciRounds: r.ciRounds,
    ciRoundsPerRun: round(r.ciRoundsPerRun, 2),
    runsNeedingHuman: r.runsNeedingHuman,
    takeovers: r.takeovers,
    questions: r.questions,
    followUps: r.followUps.length,
    activeUsers: r.activeUsers,
    plansWritten: r.plansWritten,
    plansApproved: r.plansApproved,
    costUsd: round(r.costUsd),
    costPerMergedPrUsd: round(r.costPerMergedPr),
  };
}

const HEAD: Record<keyof ReturnType<typeof figures>, string> = {
  runsStarted: "Runs handed off",
  prsOpened: "PRs opened",
  prsMerged: "PRs merged",
  prsClosedWithoutMerge: "PRs closed without merge",
  mergeRate: "Merge rate",
  handoffToPrMedianHours: "Hand-off to PR, median (h)",
  handoffToPrP75Hours: "Hand-off to PR, p75 (h)",
  prToFirstReviewMedianHours: "PR to first review, median (h)",
  prToFirstReviewP75Hours: "PR to first review, p75 (h)",
  prToMergeMedianHours: "PR to merge, median (h)",
  prToMergeP75Hours: "PR to merge, p75 (h)",
  reviewSlaBreaches: "Review SLA breaches",
  ciRounds: "CI rounds",
  ciRoundsPerRun: "CI rounds per run",
  runsNeedingHuman: "Runs that needed a person",
  takeovers: "Take-overs",
  questions: "Questions asked",
  followUps: "Merged PRs needing follow-up",
  activeUsers: "Active people",
  plansWritten: "Plans written",
  plansApproved: "Plans approved",
  costUsd: "Cost (USD)",
  costPerMergedPrUsd: "Cost per merged PR (USD)",
};

const cell = (v: string | number | null) => csvCell(v === null ? "" : String(v));
const line = (cells: (string | number | null)[]) => cells.map(cell).join(",");
const csv = (rows: (string | number | null)[][]) => rows.map(line).join("\r\n") + "\r\n";

/** One row per team (or per cost centre, with `label`), then the total. */
export function summaryCsv(total: InsightsReport, teams: readonly { name: string; report: InsightsReport }[], label = "Team"): string {
  const keys = Object.keys(HEAD) as (keyof typeof HEAD)[];
  const row = (name: string, r: InsightsReport) => {
    const f = figures(r);
    return [name, ...keys.map((k) => f[k])];
  };
  return csv([[label, ...keys.map((k) => HEAD[k])], ...teams.map((t) => row(t.name, t.report)), row("Total", total)]);
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Every agent PR in the period, one per row, with the timestamps GitHub shows: to reconcile the figures. The last column names its code host (gustwork#212). */
export function prsCsv(prs: readonly { pr: InsightPr; followUp: FollowUp | null; host?: CodeHostKind }[]): string {
  return csv([
    ["Repository", "PR", "URL", "Title", "Blueprint", "Handed off", "Opened", "First review", "Merged", "Closed", "State", "Follow-up", "Follow-up PR", "Code host"],
    ...prs.map(({ pr: p, followUp: f, host }) => {
      return [p.repo, p.number, p.url, p.title, p.blueprint, iso(p.handedOffAt), iso(p.createdAt), iso(p.firstReviewedAt), iso(p.mergedAt), iso(p.closedAt), p.state, f?.reason ?? null, f?.by?.url ?? null, host ? codeHostTerms(host).name : null];
    }),
  ]);
}

export interface PrJson {
  repo: string;
  number: number;
  url: string;
  title: string;
  blueprint: string;
  handedOffAt: string;
  openedAt: string;
  firstReviewedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  state: string;
  followUp: { reason: FollowUpReason; by: string | null } | null;
  /** The code host it is on (gustwork#212). */
  codeHost: CodeHostKind | null;
}

export function prJson({ pr: p, followUp: f, host }: { pr: InsightPr; followUp: FollowUp | null; host?: CodeHostKind }): PrJson {
  return {
    repo: p.repo,
    number: p.number,
    url: p.url,
    title: p.title,
    blueprint: p.blueprint,
    handedOffAt: p.handedOffAt.toISOString(),
    openedAt: p.createdAt.toISOString(),
    firstReviewedAt: iso(p.firstReviewedAt),
    mergedAt: iso(p.mergedAt),
    closedAt: iso(p.closedAt),
    state: p.state,
    followUp: f ? { reason: f.reason, by: f.by?.url ?? null } : null,
    codeHost: host ?? null,
  };
}
