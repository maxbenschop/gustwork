import { check } from "@gustwork/core";
import type { NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { currentUser } from "@/lib/auth";
import { GROUPS, usageCsv, type GroupKey } from "@/lib/usage-report";
import { loadBreakdown, usageScope } from "../data";

/**
 * GET /admin/usage/export?group=teams&month=2026-11: the Usage page's breakdown
 * table as CSV, with the same rows and the same visibility rules as the page.
 */
export async function GET(req: NextRequest) {
  const me = await currentUser();
  // A business unit's admin whose role lacks View usage exports their units' rows only, like the page shows.
  const scope = usageScope(me);
  if (!scope) return new Response(check(me, "view_usage").reason ?? "No access.", { status: 403 });
  const raw = req.nextUrl.searchParams.get("group");
  const group: GroupKey = GROUPS.find((g) => g.key === raw)?.key ?? "teams";
  const { from, rows } = await loadBreakdown({
    month: req.nextUrl.searchParams.get("month") ?? undefined,
    group,
    me,
    everyone: check(me, "manage_budgets").allowed,
    scope,
  });
  const month = from.toISOString().slice(0, 7);
  await audit(me, { action: "usage.exported", data: { scope, group, month, rows: rows.length, ...(scope === "units" ? { unitIds: me.adminOf ?? [] } : {}) } });
  const name = `gustwork-usage-${group}-${month}.csv`;
  return new Response(usageCsv(group, rows), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
  });
}
