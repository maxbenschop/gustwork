import { check } from "@gustwork/core";
import { api, ApiError, json } from "@/lib/api";
import { audit } from "@/lib/audit";
import { loadInsights } from "@/lib/insights";
import { figures, prJson } from "@/lib/insights-export";

/**
 * GET /api/v1/insights?period=30d|90d|YYYY-MM&team=&workspace=&blueprint=&followUpDays=&prs=1
 * (docs/insights.md): the Insights page's figures, per team and in total, with the weekly trend.
 * Same visibility as the page: View usage, and Manage budgets for teams other than your own.
 * `prs=1` adds every agent PR behind the figures.
 */
export const GET = api(async (actor, req) => {
  const view = check(actor, "view_usage");
  if (!view.allowed) throw new ApiError(403, view.reason, "forbidden");
  const q = new URL(req.url).searchParams;
  const i = await loadInsights(actor, {
    period: q.get("period"),
    team: q.get("team"),
    workspace: q.get("workspace"),
    blueprint: q.get("blueprint"),
    followUpDays: q.get("followUpDays"),
  });
  const withPrs = q.get("prs") === "1";
  await audit(actor, { action: "insights.exported", data: { what: withPrs ? "summary and prs" : "summary", period: i.period.key, format: "json", filters: i.filters, allTeams: i.everyone } }, undefined, "cli");
  return json({
    period: { key: i.period.key, from: i.period.from.toISOString(), to: i.period.to.toISOString() },
    filters: i.filters,
    allTeams: i.everyone,
    reviewSlaHours: i.slaHours,
    total: figures(i.report),
    teams: i.byTeam.map((t) => ({ team: t.key === "none" ? null : t.key, name: t.name, ...figures(t.report) })),
    costCentres: i.byCostCentre.map((t) => ({ costCentre: t.key === "none" ? null : t.key, ...figures(t.report) })),
    // Per code host when the install has more than one (gustwork#212); empty otherwise.
    codeHosts: i.byHost.map((t) => ({ codeHost: t.key, name: t.name, ...figures(t.report) })),
    trend: i.trend.map((p) => ({ week: p.week.toISOString().slice(0, 10), runsStarted: p.runsStarted, prsOpened: p.prsOpened, prsMerged: p.prsMerged, activeUsers: p.activeUsers })),
    activeUsersByTeam: i.adoption.map((a) => ({ team: a.key === "none" ? null : a.key, name: a.name, weeks: a.weeks })),
    ...(withPrs ? { prs: i.prs.map(prJson) } : {}),
  });
});
