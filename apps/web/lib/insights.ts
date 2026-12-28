import "server-only";
import {
  activeUsersByTeam,
  computeInsights,
  codeHostTerms,
  costCentreFor,
  FOLLOW_UP_DAYS,
  followUpOf,
  forTeam,
  forTeams,
  forWorkspaces,
  insightsPeriod,
  insightsPeriods,
  REVIEW_SLA_HOURS,
  reviewBacklogByWorkspace,
  workspaceCodeHost,
  trendWeeks,
  weeklyTrend,
  type Actor,
  type CodeHostKind,
  type FollowUp,
  type InsightPr,
  type InsightsPeriod,
  type InsightsReport,
  type TrendPoint,
} from "@gustwork/core";
import { businessUnits, loadInsightsData, loadReviewBacklog, runs, teams, workspaces } from "@gustwork/db";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { codeHostKinds, codeHostKind } from "./code-host";
import { db } from "./db";
import { insightsScope, NO_TEAM } from "./insights-scope";

/** Hours a PR may wait for its first review (GUSTWORK_REVIEW_SLA_HOURS, default 4), as in the review inbox. */
export const slaHours = () => Number(process.env.GUSTWORK_REVIEW_SLA_HOURS) || REVIEW_SLA_HOURS;

export interface InsightsFilters {
  period?: string | null;
  team?: string | null;
  workspace?: string | null;
  blueprint?: string | null;
  followUpDays?: string | number | null;
}

export interface TeamRow {
  key: string;
  name: string;
  report: InsightsReport;
}

/** A pull or merge request, with the code host it is on (gustwork#212). */
export interface PrRow {
  pr: InsightPr;
  followUp: FollowUp | null;
  host: CodeHostKind;
}

export interface Insights {
  period: InsightsPeriod;
  periods: InsightsPeriod[];
  everyone: boolean;
  /** What the filters resolved to; unknown or hidden values are dropped. */
  filters: { team: string | null; workspace: string | null; blueprint: string | null; followUpDays: number };
  options: { teams: { id: string; name: string }[]; workspaces: { id: string; name: string; teamId: string | null }[]; blueprints: string[] };
  report: InsightsReport;
  byTeam: TeamRow[];
  /** The same figures per cost centre (a team's own, else its business unit's). Empty while no team has one. */
  byCostCentre: TeamRow[];
  trend: TrendPoint[];
  adoption: { key: string; name: string; weeks: number[] }[];
  /** Agent PRs open (not merged or closed) at the end of each trend week, per workspace (gustwork#214). */
  backlog: { key: string; name: string; weeks: number[] }[];
  /** The same figures per code host, when the install has more than one (gustwork#212). Empty otherwise. */
  byHost: TeamRow[];
  /** Every code host the install reaches, the default first. */
  hosts: CodeHostKind[];
  /** The code host of each workspace, for naming a change in a list that mixes hosts. */
  hostOf: (workspaceId: string) => CodeHostKind;
  /** Agent PRs opened, first reviewed, merged or closed in the period, newest first: to check against GitHub. */
  prs: PrRow[];
  slaHours: number;
}

/** Everything the Insights page, its CSV and the API show, for one person and one set of filters. */
export async function loadInsights(me: Actor, f: InsightsFilters, now = new Date()): Promise<Insights> {
  const period = insightsPeriod(f.period, now);
  const followUpDays = Math.min(90, Math.max(1, Math.round(Number(f.followUpDays)) || FOLLOW_UP_DAYS));

  const [allTeams, allWorkspaces] = await Promise.all([
    db
      .select({ id: teams.id, name: teams.name, costCentre: teams.costCentre, unitCostCentre: businessUnits.costCentre })
      .from(teams)
      .leftJoin(businessUnits, eq(teams.unitId, businessUnits.id))
      .orderBy(asc(teams.name)),
    db.select({ id: workspaces.id, name: workspaces.name, teamId: workspaces.teamId, codeHost: workspaces.codeHost }).from(workspaces).orderBy(asc(workspaces.name)),
  ]);
  const [hosts, fallback] = await Promise.all([codeHostKinds(), codeHostKind()]);
  const hostById = new Map(allWorkspaces.map((w) => [w.id, workspaceCodeHost(w.codeHost, fallback)] as const));
  const hostOf = (workspaceId: string) => hostById.get(workspaceId) ?? fallback;
  const { everyone, teams: visibleTeams, workspaces: visibleWorkspaces, team, workspace, workspaceIds } = insightsScope(me, {
    teams: allTeams,
    workspaces: allWorkspaces,
    team: f.team,
    workspace: f.workspace,
  });

  const blueprintRows = await (visibleWorkspaces.length
    ? db
        .selectDistinct({ blueprint: runs.blueprint })
        .from(runs)
        .where(everyone ? sql`true` : inArray(runs.workspaceId, visibleWorkspaces.map((w) => w.id)))
        .orderBy(asc(runs.blueprint))
    : Promise.resolve([]));
  const blueprints = blueprintRows.map((b) => b.blueprint);
  const blueprint = blueprints.find((b) => b === f.blueprint) ?? null;

  // One load covers the period and the trend's weeks before it.
  const weeks = trendWeeks(period.to);
  const loadFrom = new Date(Math.min(period.from.getTime(), weeks[0]!.getTime()));
  const [data, backlogPrs] = await Promise.all([
    loadInsightsData(db, { from: loadFrom, to: period.to, workspaceIds, blueprint, followUpDays }),
    loadReviewBacklog(db, { from: weeks[0]!, to: period.to, workspaceIds }),
  ]);
  const sla = slaHours();
  const opts = { from: period.from, to: period.to, now, slaHours: sla, followUpDays };

  // A revert or fix may come from a workspace this person can't see: keep the reason, not the link.
  const seen = new Set(visibleWorkspaces.map((w) => w.id));
  const redact = (f: FollowUp): FollowUp => (everyone || !f.by || seen.has(f.by.workspaceId) ? f : { ...f, by: null });
  const compute = (d: typeof data) => {
    const r = computeInsights(d, opts);
    return { ...r, followUps: r.followUps.map(redact) };
  };

  const teamName = new Map<string | null, string>([[null, "No team"], ...allTeams.map((t) => [t.id, t.name] as const)]);
  const teamIds = [...new Set([...data.runs, ...data.prs, ...data.activity].map((r) => r.teamId))];
  const byTeam = teamIds
    .map((id) => ({ key: id ?? NO_TEAM, name: teamName.get(id) ?? "Removed team", report: compute(forTeam(data, id)) }))
    .filter((t) => t.report.runsStarted || t.report.prsOpened || t.report.prsMerged || t.report.activeUsers)
    .sort((a, b) => b.report.prsMerged - a.report.prsMerged || b.report.runsStarted - a.report.runsStarted || a.name.localeCompare(b.name));

  // Cost centres: every team charged to one counts together; teams without one, and workspaces without a team, under "No cost centre".
  const centreOf = new Map<string | null, string | null>(allTeams.map((t) => [t.id, costCentreFor(t, { costCentre: t.unitCostCentre })] as const));
  const centres = [...new Set(teamIds.map((id) => centreOf.get(id) ?? null))];
  const byCostCentre = centres.some((c) => c !== null)
    ? centres
        .map((c) => ({ key: c ?? NO_TEAM, name: c ?? "No cost centre", report: compute(forTeams(data, (id) => (centreOf.get(id) ?? null) === c)) }))
        .filter((t) => t.report.runsStarted || t.report.prsOpened || t.report.prsMerged || t.report.activeUsers)
        .sort((a, b) => b.report.costUsd - a.report.costUsd || a.name.localeCompare(b.name))
    : [];

  // Several code hosts (gustwork#212): the same figures per host. Bitbucket Cloud and Data Center are one connection, so one row.
  const family = (k: CodeHostKind): CodeHostKind => (k === "bitbucket-dc" ? "bitbucket" : k);
  const byHost =
    hosts.length > 1
      ? [...new Set(hosts.map(family))]
          .map((k) => ({ key: k, name: codeHostTerms(k).name, report: compute(forWorkspaces(data, (id) => family(hostOf(id)) === k)) }))
          .filter((t) => t.report.runsStarted || t.report.prsOpened || t.report.prsMerged || t.report.activeUsers)
      : [];

  return {
    period,
    periods: insightsPeriods(now),
    everyone,
    filters: { team, workspace, blueprint, followUpDays },
    options: {
      teams: visibleTeams.map((t) => ({ id: t.id, name: t.name })),
      workspaces: visibleWorkspaces,
      blueprints,
    },
    report: compute(data),
    byTeam,
    byCostCentre,
    byHost,
    hosts,
    hostOf,
    trend: weeklyTrend(data, weeks, now, sla),
    adoption: activeUsersByTeam(data.activity, weeks)
      .map((r) => ({ key: r.teamId ?? NO_TEAM, name: teamName.get(r.teamId) ?? "Removed team", weeks: r.weeks }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    backlog: reviewBacklogByWorkspace(backlogPrs, weeks, now)
      .map((r) => ({ key: r.workspaceId, name: allWorkspaces.find((w) => w.id === r.workspaceId)?.name ?? "Removed workspace", weeks: r.weeks }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    prs: data.prs
      .filter((p) => [p.createdAt, p.firstReviewedAt, p.mergedAt, p.closedAt].some((d) => d && d >= period.from && d < period.to))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((pr) => {
        const f = followUpOf(pr, data.candidates, followUpDays);
        return { pr, followUp: f && redact(f), host: hostOf(pr.workspaceId) };
      }),
    slaHours: sla,
  };
}
