import { check } from "@gustwork/core";
import type { NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { currentUser } from "@/lib/auth";
import { loadInsights } from "@/lib/insights";
import { prsCsv, summaryCsv } from "@/lib/insights-export";

/**
 * GET /admin/insights/export?what=summary|prs&period=…&team=…&workspace=…&blueprint=…: Insights as
 * CSV, with the same filters and visibility as the page. `prs` lists every agent PR behind the
 * figures with its GitHub timestamps, to check them against GitHub.
 */
export async function GET(req: NextRequest) {
  const me = await currentUser();
  const view = check(me, "view_usage");
  if (!view.allowed) return new Response(view.reason, { status: 403 });
  const q = req.nextUrl.searchParams;
  const insights = await loadInsights(me, {
    period: q.get("period"),
    team: q.get("team"),
    workspace: q.get("workspace"),
    blueprint: q.get("blueprint"),
    followUpDays: q.get("followUpDays"),
  });
  const asked = q.get("what");
  const what = asked === "prs" ? "prs" : asked === "cost-centres" ? "cost-centres" : asked === "code-hosts" ? "code-hosts" : "summary";
  const body =
    what === "prs"
      ? prsCsv(insights.prs)
      : what === "cost-centres"
        ? summaryCsv(insights.report, insights.byCostCentre, "Cost centre")
        : what === "code-hosts"
          ? summaryCsv(insights.report, insights.byHost, "Code host")
          : summaryCsv(insights.report, insights.byTeam);
  await audit(me, { action: "insights.exported", data: { what, period: insights.period.key, format: "csv", filters: insights.filters, allTeams: insights.everyone } });
  const name = `gustwork-insights-${what}-${insights.period.key}.csv`;
  return new Response(body, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
  });
}
