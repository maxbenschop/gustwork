import { api, ApiError, json } from "@/lib/api";
import { audit } from "@/lib/audit";
import { chargebackCsv, chargebackJson } from "@/lib/usage-report";
import { chargebackScope, loadChargeback } from "@/app/(app)/admin/usage/data";

/**
 * GET /api/v1/chargeback?month=YYYY-MM&format=json|csv (docs/business-units.md): the month's spend
 * per cost centre, business unit and team, and its total, which equals the Usage page's total.
 * This month and the five before; without `month`, this month so far. Needs Manage budgets; a
 * business unit's admin gets their own units' lines (`scope: "units"`).
 */
export const GET = api(async (actor, req) => {
  const scope = chargebackScope(actor);
  if (!scope) throw new ApiError(403, "The chargeback export needs Manage budgets, or being an admin of a business unit.", "forbidden");
  const q = new URL(req.url).searchParams;
  const report = await loadChargeback({ month: q.get("month") ?? undefined, me: actor, scope });
  const format = q.get("format") === "csv" ? "csv" : "json";
  await audit(actor, { action: "chargeback.exported", data: { scope, month: report.month, format, ...(scope === "units" ? { unitIds: actor.adminOf ?? [] } : {}) } }, undefined, "cli");
  if (format === "csv") {
    return new Response(chargebackCsv(report.month, report), { headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" } });
  }
  return json({ scope, ...chargebackJson(report.month, report) });
});
