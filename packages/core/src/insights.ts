/**
 * Insights (docs/insights.md, HALL-64): adoption and outcomes of agent work for engineering
 * leaders, next to what Usage shows about cost. Pure functions only: the rows come from
 * `loadInsightsData` in @gustwork/db, and the web page, its CSV and API export, and the
 * worker's monthly digest all compute their numbers here, so they always agree.
 *
 * What counts where:
 * - Run figures (started, CI rounds, needed a human, take-overs, questions, cost) count in the
 *   period the run was handed off (created).
 * - PR figures count in the period of their own event: opened (created), first reviewed,
 *   merged, closed without merge. They are the same timestamps GitHub shows.
 * - Merge rate is merged / (merged + closed without merge) among PRs decided in the period.
 */

export const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
/** How long after a merge a revert or a fix counts as a follow-up, unless asked otherwise. */
export const FOLLOW_UP_DAYS = 7;
/** Weeks the trend shows. */
export const TREND_WEEKS = 12;

export interface InsightRun {
  id: string;
  createdAt: Date;
  createdBy: string | null;
  workspaceId: string;
  teamId: string | null;
  blueprint: string;
  status: string;
  /** Model spend of all its calls plus sandbox cost; unpriced parts count as $0. */
  costUsd: number;
  /** CI rounds the run waited on, over all its PRs. */
  ciRounds: number;
  /** Questions the agent asked in the run. */
  questions: number;
  takeovers: number;
}

export interface InsightPr {
  id: string;
  runId: string;
  workspaceId: string;
  teamId: string | null;
  blueprint: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  files: readonly string[];
  /** When the run was handed off: the start of "hand-off to PR". */
  handedOffAt: Date;
  createdAt: Date;
  firstReviewedAt: Date | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  state: string;
  /** The deploy outcome of its run (docs/deploys.md), when deploys are reported. */
  deployStatus: string | null;
}

/** A later PR in a repository of a merged one: a possible revert or fix of it. */
export interface FollowUpCandidate {
  id: string;
  /** Possibly a workspace the person looking can't see: show its link only if they can. */
  workspaceId: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  files: readonly string[];
  createdAt: Date;
}

/** One person active in one workspace on one day (UTC): started a run, wrote a message, reviewed a plan. */
export interface InsightActivity {
  userId: string;
  day: string;
  workspaceId: string;
  teamId: string | null;
}

export interface InsightPlanEvent {
  planId: string;
  at: Date;
  workspaceId: string;
  teamId: string | null;
}

export interface InsightsData {
  runs: readonly InsightRun[];
  prs: readonly InsightPr[];
  candidates: readonly FollowUpCandidate[];
  activity: readonly InsightActivity[];
  /** Plan versions written. */
  planVersions: readonly InsightPlanEvent[];
  /** Approvals given to a plan version. */
  planApprovals: readonly InsightPlanEvent[];
}

export interface Duration {
  count: number;
  medianMs: number;
  p75Ms: number;
}

export type FollowUpReason = "rolled_back" | "deploy_failed" | "reverted" | "fixed";
export const FOLLOW_UP_LABEL: Record<FollowUpReason, string> = {
  rolled_back: "Deploy rolled back",
  deploy_failed: "Deploy failed",
  reverted: "Reverted",
  fixed: "Fixed by a later PR",
};

export interface FollowUp {
  pr: InsightPr;
  reason: FollowUpReason;
  /** The PR that reverted or fixed it. */
  by: FollowUpCandidate | null;
}

export interface InsightsReport {
  from: Date;
  to: Date;
  runsStarted: number;
  prsOpened: number;
  prsMerged: number;
  prsClosedUnmerged: number;
  /** Merged / (merged + closed without merge), 0..1; null when nothing was decided. */
  mergeRate: number | null;
  handoffToPr: Duration | null;
  prToFirstReview: Duration | null;
  prToMerge: Duration | null;
  /** PRs opened in the period that waited longer than the review SLA for their first review. */
  slaBreaches: number;
  ciRounds: number;
  /** Average CI rounds per run that waited on CI at least once; null without any. */
  ciRoundsPerRun: number | null;
  runsNeedingHuman: number;
  takeovers: number;
  questions: number;
  followUps: FollowUp[];
  activeUsers: number;
  plansWritten: number;
  plansApproved: number;
  costUsd: number;
  /** Cost of the runs handed off in the period over the PRs merged in it; null without merges. */
  costPerMergedPr: number | null;
}

export interface InsightsOptions {
  from: Date;
  to: Date;
  now: Date;
  slaHours: number;
  followUpDays?: number;
}

const within = (d: Date | null, from: Date, to: Date): d is Date => !!d && d >= from && d < to;
const dayWithin = (day: string, from: Date, to: Date) => {
  const t = Date.parse(`${day}T00:00:00Z`);
  // A day counts if any of it falls in the period.
  return t + DAY_MS > from.getTime() && t < to.getTime();
};

/** Nearest-rank percentile of sorted numbers. */
function percentile(sorted: readonly number[], p: number): number {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i]!;
}

export function duration(values: readonly number[]): Duration | null {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (v.length === 0) return null;
  return { count: v.length, medianMs: percentile(v, 0.5), p75Ms: percentile(v, 0.75) };
}

const FIX = /\b(fix|fixes|fixed|hotfix|bugfix)\b/i;

/**
 * Files many unrelated PRs touch (lockfiles, package manifests, changelogs): sharing one of them
 * says nothing about one PR fixing another, so they don't count as overlap.
 */
const SHARED_FILE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|package\.json|Cargo\.lock|go\.sum|go\.mod|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|mix\.lock|flake\.lock|CHANGELOG(\.[a-z]+)?|CHANGES(\.[a-z]+)?|\.changeset\/[^/]+)$/i;
export const isSharedFile = (path: string) => SHARED_FILE.test(path);

/**
 * Why a merged agent PR needed follow-up, if it did: its run's deploy was rolled back or failed
 * (docs/deploys.md), or within `days` of the merge a PR in the same repository reverted it
 * ("Revert …" naming its title or number) or fixed it (a "fix" title touching one of its files,
 * lockfiles, manifests and changelogs aside).
 * Only PRs Gustwork knows about are seen as reverts or fixes: a fix a person pushed straight to
 * the branch, or opened without Gustwork, is not.
 */
export function followUpOf(pr: InsightPr, candidates: readonly FollowUpCandidate[], days = FOLLOW_UP_DAYS): FollowUp | null {
  if (!pr.mergedAt) return null;
  if (pr.deployStatus === "rolled_back") return { pr, reason: "rolled_back", by: null };
  if (pr.deployStatus === "failure") return { pr, reason: "deploy_failed", by: null };
  const end = pr.mergedAt.getTime() + days * DAY_MS;
  const later = candidates
    .filter((c) => c.id !== pr.id && c.repo.toLowerCase() === pr.repo.toLowerCase() && c.createdAt > pr.mergedAt! && c.createdAt.getTime() <= end)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const title = pr.title.trim().toLowerCase();
  const revert = later.find((c) => /^revert\b/i.test(c.title.trim()) && (new RegExp(`#${pr.number}\\b`).test(c.title) || (title.length > 0 && c.title.toLowerCase().includes(title))));
  if (revert) return { pr, reason: "reverted", by: revert };
  const files = new Set(pr.files.filter((f) => !isSharedFile(f)));
  const fix = later.find((c) => FIX.test(c.title) && c.files.some((f) => files.has(f)));
  if (fix) return { pr, reason: "fixed", by: fix };
  return null;
}

/** The report for one period. Rows outside it are ignored, so the same data can serve the trend too. */
export function computeInsights(data: InsightsData, o: InsightsOptions): InsightsReport {
  const { from, to } = o;
  const runs = data.runs.filter((r) => within(r.createdAt, from, to));
  const opened = data.prs.filter((p) => within(p.createdAt, from, to));
  const merged = data.prs.filter((p) => within(p.mergedAt, from, to));
  const closedUnmerged = data.prs.filter((p) => !p.mergedAt && p.state === "closed" && within(p.closedAt, from, to));
  const decided = merged.length + closedUnmerged.length;
  const slaMs = o.slaHours * 3_600_000;
  const slaBreaches = opened.filter((p) => {
    // Waiting ends at the first review, or when the PR stopped needing one (merged or closed).
    const end = p.firstReviewedAt ?? p.mergedAt ?? p.closedAt ?? o.now;
    return end.getTime() - p.createdAt.getTime() > slaMs;
  }).length;
  const withCi = runs.filter((r) => r.ciRounds > 0);
  const ciRounds = runs.reduce((n, r) => n + r.ciRounds, 0);
  const costUsd = runs.reduce((n, r) => n + r.costUsd, 0);
  const followUps = merged.flatMap((p) => followUpOf(p, data.candidates, o.followUpDays) ?? []);
  const active = new Set(data.activity.filter((a) => dayWithin(a.day, from, to)).map((a) => a.userId));
  return {
    from,
    to,
    runsStarted: runs.length,
    prsOpened: opened.length,
    prsMerged: merged.length,
    prsClosedUnmerged: closedUnmerged.length,
    mergeRate: decided > 0 ? merged.length / decided : null,
    handoffToPr: duration(opened.map((p) => p.createdAt.getTime() - p.handedOffAt.getTime())),
    prToFirstReview: duration(data.prs.filter((p) => within(p.firstReviewedAt, from, to)).map((p) => p.firstReviewedAt!.getTime() - p.createdAt.getTime())),
    prToMerge: duration(merged.map((p) => p.mergedAt!.getTime() - p.createdAt.getTime())),
    slaBreaches,
    ciRounds,
    ciRoundsPerRun: withCi.length ? ciRounds / withCi.length : null,
    runsNeedingHuman: runs.filter((r) => r.status === "needs_human" || r.questions > 0 || r.takeovers > 0).length,
    takeovers: runs.reduce((n, r) => n + r.takeovers, 0),
    questions: runs.reduce((n, r) => n + r.questions, 0),
    followUps,
    activeUsers: active.size,
    plansWritten: new Set(data.planVersions.filter((v) => within(v.at, from, to)).map((v) => v.planId)).size,
    plansApproved: new Set(data.planApprovals.filter((v) => within(v.at, from, to)).map((v) => v.planId)).size,
    costUsd,
    costPerMergedPr: merged.length > 0 ? costUsd / merged.length : null,
  };
}

/** Rows that belong to one team ("none" for workspaces without one). */
export function forTeam(data: InsightsData, teamId: string | null): InsightsData {
  return forTeams(data, (id) => id === teamId);
}

/** Rows of the teams `includes` picks: one team, or every team charged to one cost centre. */
export function forTeams(data: InsightsData, includes: (teamId: string | null) => boolean): InsightsData {
  const mine = (r: { teamId: string | null }) => includes(r.teamId);
  return {
    runs: data.runs.filter(mine),
    prs: data.prs.filter(mine),
    // A revert or fix may come from another team's work in the same repository.
    candidates: data.candidates,
    activity: data.activity.filter(mine),
    planVersions: data.planVersions.filter(mine),
    planApprovals: data.planApprovals.filter(mine),
  };
}

/** Rows of the workspaces `includes` picks: one code host's (gustwork#212). */
export function forWorkspaces(data: InsightsData, includes: (workspaceId: string) => boolean): InsightsData {
  const mine = (r: { workspaceId: string }) => includes(r.workspaceId);
  return {
    runs: data.runs.filter(mine),
    prs: data.prs.filter(mine),
    candidates: data.candidates,
    activity: data.activity.filter(mine),
    planVersions: data.planVersions.filter(mine),
    planApprovals: data.planApprovals.filter(mine),
  };
}

/** Monday 00:00 UTC of the week `d` falls in. */
export function weekStart(d: Date): Date {
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS);
}

/** The Mondays of the `count` weeks up to and including the week before `to` ends. */
export function trendWeeks(to: Date, count = TREND_WEEKS): Date[] {
  const last = weekStart(new Date(to.getTime() - 1));
  return Array.from({ length: count }, (_, i) => new Date(last.getTime() - (count - 1 - i) * WEEK_MS));
}

export interface TrendPoint {
  week: Date;
  runsStarted: number;
  prsOpened: number;
  prsMerged: number;
  activeUsers: number;
}

/** Weekly figures for the trend chart. */
export function weeklyTrend(data: InsightsData, weeks: readonly Date[], now: Date, slaHours: number): TrendPoint[] {
  return weeks.map((week) => {
    const r = computeInsights(data, { from: week, to: new Date(week.getTime() + WEEK_MS), now, slaHours });
    return { week, runsStarted: r.runsStarted, prsOpened: r.prsOpened, prsMerged: r.prsMerged, activeUsers: r.activeUsers };
  });
}

/** Distinct active people per team and week: the adoption table. Teams with no activity in any week are left out. */
export function activeUsersByTeam(activity: readonly InsightActivity[], weeks: readonly Date[]): { teamId: string | null; weeks: number[] }[] {
  const teams = new Map<string | null, Set<string>[]>();
  const index = new Map(weeks.map((w, i) => [w.getTime(), i]));
  for (const a of activity) {
    const i = index.get(weekStart(new Date(`${a.day}T00:00:00Z`)).getTime());
    if (i === undefined) continue;
    const sets = teams.get(a.teamId) ?? teams.set(a.teamId, weeks.map(() => new Set<string>())).get(a.teamId)!;
    sets[i]!.add(a.userId);
  }
  return [...teams.entries()].map(([teamId, sets]) => ({ teamId, weeks: sets.map((s) => s.size) }));
}

/** "45 min", "3.2 h", "2.5 d". */
export function formatSpan(ms: number): string {
  if (ms < 60_000) return "<1 min";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 2 * DAY_MS) return `${(ms / 3_600_000).toFixed(1).replace(/\.0$/, "")} h`;
  return `${(ms / DAY_MS).toFixed(1).replace(/\.0$/, "")} d`;
}

export interface InsightsPeriod {
  key: string;
  label: string;
  from: Date;
  to: Date;
}

/** The periods to choose from: the last 30 and 90 days, and this month and the five before. */
export function insightsPeriods(now: Date): InsightsPeriod[] {
  const rolling = (days: number): InsightsPeriod => ({ key: `${days}d`, label: `Last ${days} days`, from: new Date(now.getTime() - days * DAY_MS), to: now });
  const months = Array.from({ length: 6 }, (_, i): InsightsPeriod => {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    return { key: from.toISOString().slice(0, 7), label: from.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }), from, to: to > now ? now : to };
  });
  return [rolling(30), rolling(90), ...months];
}

/** The period `?period=` asks for; the last 30 days when it is missing or unknown. */
export function insightsPeriod(raw: string | null | undefined, now: Date): InsightsPeriod {
  const all = insightsPeriods(now);
  return all.find((p) => p.key === raw) ?? all[0]!;
}

/** The calendar month before `now`'s: what the monthly digest covers. */
export function previousMonth(now: Date): InsightsPeriod {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { key: from.toISOString().slice(0, 7), label: from.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }), from, to };
}

const pct = (x: number | null) => (x === null ? "no PRs decided" : `${Math.round(x * 100)}%`);
const dur = (d: Duration | null) => (d ? formatSpan(d.medianMs) : "none");
const money = (n: number) => `$${n.toFixed(2)}`;

/** The monthly digest's text: the key figures, one per line, plain text (the email escapes it). */
export function digestText(r: InsightsReport, previous: InsightsReport | null): string {
  const change = (now: number, before: number | undefined) => (before === undefined ? "" : now === before ? " (same as the month before)" : ` (${now > before ? "+" : ""}${now - before} on the month before)`);
  return [
    `Runs handed off: ${r.runsStarted}${change(r.runsStarted, previous?.runsStarted)}`,
    `PRs opened: ${r.prsOpened}, merged: ${r.prsMerged}${change(r.prsMerged, previous?.prsMerged)}, closed without merge: ${r.prsClosedUnmerged}`,
    `Merge rate: ${pct(r.mergeRate)}`,
    `Median hand-off to PR: ${dur(r.handoffToPr)}; PR to first review: ${dur(r.prToFirstReview)}; PR to merge: ${dur(r.prToMerge)}`,
    `PRs over the review SLA: ${r.slaBreaches}`,
    `Runs that needed a person: ${r.runsNeedingHuman} (${r.takeovers} take-overs, ${r.questions} questions)`,
    `Merged PRs needing follow-up: ${r.followUps.length}`,
    `Active people: ${r.activeUsers}${change(r.activeUsers, previous?.activeUsers)}`,
    `Plans written: ${r.plansWritten}, approved: ${r.plansApproved}`,
    `Cost per merged PR: ${r.costPerMergedPr === null ? "no merges" : money(r.costPerMergedPr)}`,
  ].join("\n");
}
