import type { NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { currentUser } from "@/lib/auth";
import { chargebackCsv } from "@/lib/usage-report";
import { chargebackScope, loadChargeback } from "../data";

/**
 * GET /admin/usage/chargeback?month=2026-11: the month's spend per cost centre, business unit
 * and team as CSV, with a TOTAL line that equals the Usage page's total (docs/business-units.md).
 * Needs Manage budgets; a business unit's admin gets their own units' lines.
 */
export async function GET(req: NextRequest) {
  const me = await currentUser();
  const scope = chargebackScope(me);
  if (!scope) return new Response("The chargeback export needs Manage budgets, or being an admin of a business unit.", { status: 403 });
  const report = await loadChargeback({ month: req.nextUrl.searchParams.get("month") ?? undefined, me, scope });
  await audit(me, { action: "chargeback.exported", data: { scope, month: report.month, format: "csv", ...(scope === "units" ? { unitIds: me.adminOf ?? [] } : {}) } });
  return new Response(chargebackCsv(report.month, report), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="gustwork-chargeback-${report.month}.csv"`, "cache-control": "no-store" },
  });
}
