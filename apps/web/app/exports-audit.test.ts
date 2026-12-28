/**
 * gustwork#217: every export of spend and Insights figures writes one audit event, from the web
 * (source Web) and from the API (source CLI), with the scope and the month or period. What the
 * files hold has its own tests (lib/usage-report, lib/insights-export, lib/units.test.ts).
 */
import { resolveRole, type Actor } from "@gustwork/core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  actor: null as unknown as Actor & { name: string; email: string; organizationId: string },
  audits: [] as { action: string; data?: Record<string, unknown>; source: string }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ currentUser: async () => state.actor }));
vi.mock("@/lib/audit", () => ({
  audit: async (_who: unknown, input: { action: string; data?: Record<string, unknown> }, _tx?: unknown, source = "web") => void state.audits.push({ ...input, source }),
}));
vi.mock("@/lib/api", () => ({
  api: (handler: (actor: unknown, req: Request, ctx: unknown) => Promise<Response>) => (req: Request) => handler(state.actor, req, {}),
  ApiError: class extends Error {},
  json: (x: unknown) => Response.json(x),
}));
/** The scopes as in usage/data.ts; the loaders return fixed figures. */
vi.mock("@/app/(app)/admin/usage/data", async () => {
  const { check } = await import("@gustwork/core");
  const units = (me: Actor) => ((me.adminOf ?? []).length ? "units" : null);
  return {
    usageScope: (me: Actor) => (check(me, "view_usage").allowed ? "organization" : units(me)),
    chargebackScope: (me: Actor) => (check(me, "view_usage").allowed && check(me, "manage_budgets").allowed ? "organization" : units(me)),
    loadBreakdown: async () => ({ from: new Date("2026-11-01T00:00:00Z"), rows: [{}, {}] }),
    loadChargeback: async () => ({ month: "2026-11" }),
  };
});
vi.mock("@/lib/usage-report", () => ({ GROUPS: [{ key: "teams" }], usageCsv: () => "csv", chargebackCsv: () => "csv", chargebackJson: () => ({}) }));
const insights = { period: { key: "2026-11", from: new Date(), to: new Date() }, filters: { team: null, workspace: null, blueprint: null, followUpDays: 7 }, everyone: true, report: {}, byTeam: [], byCostCentre: [], byHost: [], trend: [], adoption: [], prs: [] };
vi.mock("@/lib/insights", () => ({ loadInsights: async () => insights }));
vi.mock("@/lib/insights-export", () => ({ prsCsv: () => "csv", summaryCsv: () => "csv", figures: () => ({}), prJson: () => ({}) }));

const usageExport = await import("./(app)/admin/usage/export/route");
const chargebackExport = await import("./(app)/admin/usage/chargeback/route");
const insightsExport = await import("./(app)/admin/insights/export/route");
const chargebackApi = await import("./api/v1/chargeback/route");
const insightsApi = await import("./api/v1/insights/route");

const as = (role: string, adminOf: string[] = []) => {
  state.actor = { id: `u-${role}`, name: role, email: `${role}@x`, organizationId: "org", role: resolveRole(role), teams: [], leads: [], adminOf };
};
const get = (path: string) => new NextRequest(`https://gustwork.test${path}`);

beforeEach(() => {
  state.audits = [];
  as("owner");
});

describe("exports are audited (gustwork#217)", () => {
  it("Usage, as CSV from the web, with the scope, grouping and month", async () => {
    expect((await usageExport.GET(get("/admin/usage/export?group=teams&month=2026-11"))).status).toBe(200);
    expect(state.audits).toEqual([{ action: "usage.exported", data: { scope: "organization", group: "teams", month: "2026-11", rows: 2 }, source: "web" }]);
  });

  it("a business unit admin's Usage and chargeback name the units they held", async () => {
    as("viewer", ["unit-1"]);
    await usageExport.GET(get("/admin/usage/export?month=2026-11"));
    await chargebackExport.GET(get("/admin/usage/chargeback?month=2026-11"));
    expect(state.audits.map((a) => a.data)).toEqual([
      expect.objectContaining({ scope: "units", unitIds: ["unit-1"] }),
      { scope: "units", unitIds: ["unit-1"], month: "2026-11", format: "csv" },
    ]);
  });

  it("the chargeback, from the web and the API", async () => {
    await chargebackExport.GET(get("/admin/usage/chargeback?month=2026-11"));
    await chargebackApi.GET(get("/api/v1/chargeback?month=2026-11"), {} as never);
    await chargebackApi.GET(get("/api/v1/chargeback?month=2026-11&format=csv"), {} as never);
    expect(state.audits).toEqual([
      { action: "chargeback.exported", data: { scope: "organization", month: "2026-11", format: "csv" }, source: "web" },
      { action: "chargeback.exported", data: { scope: "organization", month: "2026-11", format: "json" }, source: "cli" },
      { action: "chargeback.exported", data: { scope: "organization", month: "2026-11", format: "csv" }, source: "cli" },
    ]);
  });

  it("Insights, from the web and the API, with the period and filters", async () => {
    await insightsExport.GET(get("/admin/insights/export?what=prs&period=2026-11"));
    await insightsApi.GET(get("/api/v1/insights?period=2026-11&prs=1"), {} as never);
    expect(state.audits).toEqual([
      { action: "insights.exported", data: { what: "prs", period: "2026-11", format: "csv", filters: insights.filters, allTeams: true }, source: "web" },
      { action: "insights.exported", data: { what: "summary and prs", period: "2026-11", format: "json", filters: insights.filters, allTeams: true }, source: "cli" },
    ]);
  });

  it("records nothing when the export is refused", async () => {
    as("viewer");
    expect((await insightsExport.GET(get("/admin/insights/export"))).status).toBe(403);
    expect((await chargebackExport.GET(get("/admin/usage/chargeback"))).status).toBe(403);
    expect(state.audits).toEqual([]);
  });
});
