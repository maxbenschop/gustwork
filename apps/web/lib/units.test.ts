/**
 * HALL-78, docs/business-units.md, against a real Postgres (PGlite with Gustwork's migrations and
 * row-level security). The two things the issue asks to be proven:
 *
 * 1. A business unit's admin sees nothing outside their unit: not its workspaces, its models,
 *    environments and tools, its teams, or what it spent. (That they can change nothing there is
 *    in app/actions.test.ts, "a business unit admin".)
 * 2. The chargeback export adds up to the Usage page's total, to the cent, however Usage is grouped.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {}, has: () => false }),
  headers: async () => new Headers({ host: "gustwork.test" }),
}));
/** The request's handle, scoped to `state.org`, over PGlite as the app's role (so row-level security applies). */
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { canIn, checkWorkspaceAccess } = await import("@gustwork/core");
const { actorFor } = await import("./auth");
const { visibleWorkspaceIdsFor } = await import("./access");
const { ownership, unitsWithDetails } = await import("./units");
const { GROUPS, chargebackCsv, chargebackJson, totalUsage } = await import("./usage-report");
const { budgetsFor, chargebackScope, loadBreakdown, loadChargeback, loadDailySpend, usageScope } = await import("@/app/(app)/admin/usage/data");
const { closeMonth, reopenMonth } = await import("@gustwork/db");
const { db: scoped } = await import("@/lib/db");
const { eq } = await import("drizzle-orm");

type Me = NonNullable<Awaited<ReturnType<typeof actorFor>>>;
const MONTH = "2026-11";
const NOW = new Date("2026-12-04T10:00:00Z");
const HOUR = 3_600_000;

let system: ReturnType<typeof pgliteSystemDb>;
const id = {} as Record<"payments" | "risk" | "checkout" | "ledger" | "fraud" | "platform" | "wsCheckout" | "wsLedger" | "wsFraud" | "wsPlatform" | "wsNoTeam", string>;
const owns = {} as Record<"org" | "payments" | "risk", { provider: string; environment: string; tool: string }>;
let owner: Me, pat: Me, rita: Me, mel: Me, vera: Me;

beforeAll(async () => {
  state.pg = await migratedPglite();
  system = pgliteSystemDb(state.pg as PGlite);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  const o = (state.org = org!.id);
  const person = async (name: string, role: string) => (await system.insert(s.users).values({ organizationId: o, name, email: `${name.toLowerCase()}@acme.com`, role }).returning())[0]!.id;
  const [ownerId, patId, ritaId, melId] = [await person("Olga", "owner"), await person("Pat", "member"), await person("Rita", "member"), await person("Mel", "member")];
  // A Viewer (no View usage) who administers Payments, and is a plain member of Platform outside it.
  const veraId = await person("Vera", "viewer");

  const unit = async (name: string, costCentre: string | null) => (await system.insert(s.businessUnits).values({ organizationId: o, name, costCentre }).returning())[0]!.id;
  id.payments = await unit("Payments", "CC-PAY");
  id.risk = await unit("Risk", null);
  await system.insert(s.businessUnitAdmins).values([
    { organizationId: o, unitId: id.payments, userId: patId },
    { organizationId: o, unitId: id.risk, userId: ritaId },
    { organizationId: o, unitId: id.payments, userId: veraId },
  ]);

  const team = async (name: string, unitId: string | null, costCentre: string | null) => (await system.insert(s.teams).values({ organizationId: o, name, unitId, costCentre }).returning())[0]!.id;
  id.checkout = await team("Checkout", id.payments, "CC-CHK"); // its own cost centre wins over the unit's
  id.ledger = await team("Ledger", id.payments, null); // charged to the unit's
  id.fraud = await team("Fraud", id.risk, null); // neither has one
  id.platform = await team("Platform", null, "CC-PLAT");
  await system.insert(s.teamMembers).values({ organizationId: o, teamId: id.checkout, userId: melId });
  await system.insert(s.teamMembers).values({ organizationId: o, teamId: id.platform, userId: veraId });

  const things = async (label: string, unitId: string | null) => ({
    provider: (await system.insert(s.providers).values({ organizationId: o, unitId, name: `${label} models`, protocol: "anthropic", baseUrl: "https://models.example", models: ["m"] }).returning())[0]!.id,
    environment: (await system.insert(s.environments).values({ organizationId: o, unitId, name: `${label}-env`, image: "img" }).returning())[0]!.id,
    tool: (await system.insert(s.mcpServers).values({ organizationId: o, unitId, name: `${label}-tools`, url: "https://tools.example/mcp", description: "" }).returning())[0]!.id,
  });
  owns.org = await things("org", null);
  owns.payments = await things("payments", id.payments);
  owns.risk = await things("risk", id.risk);

  const workspace = async (name: string, teamId: string | null) => (await system.insert(s.workspaces).values({ organizationId: o, name, repo: `acme/${name}`, teamId }).returning())[0]!.id;
  id.wsCheckout = await workspace("checkout", id.checkout);
  id.wsLedger = await workspace("ledger", id.ledger);
  id.wsFraud = await workspace("fraud", id.fraud);
  id.wsPlatform = await workspace("platform", id.platform);
  id.wsNoTeam = await workspace("sandbox", null);

  // November's work. Amounts are awkward on purpose: sums of them must still agree to the cent.
  const at = new Date("2026-11-12T09:00:00Z");
  const run = async (workspaceId: string, createdBy: string, costs: number[], sandbox: { ms: number; rate: number | null }, status: "succeeded" | "failed" = "succeeded") => {
    const [r] = await system
      .insert(s.runs)
      .values({ organizationId: o, workspaceId, blueprint: "implement", model: "m", harness: "auto", status, createdBy, createdAt: at, startedAt: at, sandboxMs: sandbox.ms, sandboxRateUsd: sandbox.rate })
      .returning();
    for (const costUsd of costs) await call(r!.id, costUsd);
    return r!.id;
  };
  const call = (runId: string | null, costUsd: number | null, createdAt = at) =>
    system.insert(s.modelCalls).values({ organizationId: o, runId, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, inputTokens: 1000, outputTokens: 200, costUsd, latencyMs: 10, createdAt });
  await run(id.wsCheckout, melId, [1.2345, 0.1], { ms: HOUR, rate: 0.37 });
  await run(id.wsCheckout, patId, [0.3333], { ms: HOUR / 4, rate: 0.37 }, "failed");
  await run(id.wsLedger, patId, [2.0001], { ms: 2 * HOUR, rate: null });
  await run(id.wsFraud, ritaId, [7.7777, 0.0003], { ms: HOUR / 8, rate: 1.1 });
  await run(id.wsPlatform, ownerId, [4.5], { ms: 0, rate: null });
  await run(id.wsNoTeam, ownerId, [0.9], { ms: HOUR, rate: 0.2 });
  // A reviewer eval: spend outside any run. And a call with no price.
  await call(null, 0.4567);
  await call(null, null);
  // October's run, still calling a model in November: its calls count, the run and its sandbox don't.
  const [old] = await system
    .insert(s.runs)
    .values({ organizationId: o, workspaceId: id.wsLedger, blueprint: "implement", model: "m", harness: "auto", status: "succeeded", createdBy: patId, createdAt: new Date("2026-10-30T09:00:00Z"), startedAt: new Date("2026-10-30T09:00:00Z"), sandboxMs: 5 * HOUR, sandboxRateUsd: 9 })
    .returning();
  await call(old!.id, 0.0101);
  // December's spend is another month's.
  await call(null, 100, new Date("2026-12-01T09:00:00Z"));

  // Vera's own run outside her unit: not her unit's spend.
  await run(id.wsNoTeam, veraId, [0.6], { ms: 0, rate: null });
  [owner, pat, rita, mel, vera] = (await Promise.all([ownerId, patId, ritaId, melId, veraId].map((u) => actorFor(u)))) as [Me, Me, Me, Me, Me];
}, 120_000);

describe("what a business unit's admin sees", () => {
  it("administers their own unit and its teams, with their role unchanged", () => {
    expect(pat.role.name).toBe("Member");
    expect(pat.adminOf).toEqual([id.payments]);
    expect([...(pat.adminTeams ?? [])].sort()).toEqual([id.checkout, id.ledger].sort());
    expect(mel.adminOf).toEqual([]);
  });

  it("sees the workspaces of their unit's teams and no others", async () => {
    expect(((await visibleWorkspaceIdsFor(pat)) ?? []).sort()).toEqual([id.wsCheckout, id.wsLedger].sort());
    expect(await visibleWorkspaceIdsFor(rita)).toEqual([id.wsFraud]);
    for (const [ws, teamId] of [[id.wsFraud, id.fraud], [id.wsPlatform, id.platform], [id.wsNoTeam, null]] as const) {
      expect(checkWorkspaceAccess(pat, { teamId }).allowed, ws).toBe(false);
      expect(canIn(pat, "manage_workspaces", { teamId }), ws).toBe(false);
    }
    expect(checkWorkspaceAccess(pat, { teamId: id.ledger }).allowed).toBe(true);
  });

  it.each(["manage_models", "manage_environments", "manage_tools", "manage_members", "manage_budgets"] as const)("sees and changes only their own unit's with %s", async (permission) => {
    const own = await ownership(permission, pat);
    expect(own.units.map((u) => u.name)).toEqual(["Payments"]);
    expect(own.sees(id.payments)).toBe(true);
    expect(own.sees(id.risk)).toBe(false);
    expect(own.denied(id.payments)).toBeNull();
    expect(own.denied(id.risk)).toMatch(/only what your own business unit owns/);
    // The organization's own are theirs to use, so to see, never to change.
    expect(own.sees(null)).toBe(true);
    expect(own.denied(null)).not.toBeNull();
    expect(own.addTo).toEqual({ organization: false, units: [{ id: id.payments, name: "Payments" }] });
  });

  it("lists only their own unit, with its teams and what it owns", async () => {
    const mine = await unitsWithDetails(pat);
    expect(mine.map((u) => u.name)).toEqual(["Payments"]);
    expect(mine[0]!.teams.map((t) => t.name)).toEqual(["Checkout", "Ledger"]);
    expect(mine[0]!.owns.models.map((p) => p.id)).toEqual([owns.payments.provider]);
    expect(JSON.stringify(mine)).not.toContain(id.risk);
    expect((await unitsWithDetails(owner)).map((u) => u.name)).toEqual(["Payments", "Risk"]);
    // Someone in one of a unit's teams sees that unit, read-only; nobody else's.
    expect((await ownership("manage_models", mel)).units.map((u) => u.name)).toEqual(["Payments"]);
    expect((await ownership("manage_models", mel)).denied(id.payments)).not.toBeNull();
  });

  it("sees their unit's spend, and nobody else's, however Usage is grouped", async () => {
    for (const { key: group } of GROUPS) {
      const { rows } = await loadBreakdown({ month: MONTH, group, me: pat, everyone: false, now: NOW });
      // Checkout's two runs and Ledger's (one of them October's, whose November calls count).
      expect(totalUsage(rows).totalUsd, group).toBeCloseTo(1.2345 + 0.1 + 0.3333 + 2.0001 + 0.0101 + 0.37 + 0.37 / 4, 10);
      expect(rows.map((r) => r.name).join(), group).not.toMatch(/Fraud|Risk|Platform|CC-PLAT|No team|Outside a run|fraud|platform|sandbox|Rita|Olga/);
    }
  });
});

describe("the Usage page for a unit's admin whose role lacks View usage", () => {
  const UNIT_MODEL = 1.2345 + 0.1 + 0.3333 + 2.0001 + 0.0101;
  const UNIT_SANDBOX = 0.37 + 0.37 / 4;
  const from = new Date("2026-11-01T00:00:00Z");
  const to = new Date("2026-12-01T00:00:00Z");

  it("is scoped to their units; people with View usage keep the organization's, others get nothing", () => {
    expect(usageScope(vera)).toBe("units");
    expect(usageScope(owner)).toBe("organization");
    expect(usageScope(pat)).toBe("organization"); // a Member has View usage
    expect(usageScope({ ...mel, role: vera.role })).toBeNull();
  });

  it("shows key figures of the unit's runs only, however Usage is grouped", async () => {
    const org = await loadBreakdown({ month: MONTH, group: "teams", me: owner, everyone: true, scope: "organization", now: NOW });
    for (const { key: group } of GROUPS) {
      const { total, rows } = await loadBreakdown({ month: MONTH, group, me: vera, everyone: false, scope: "units", now: NOW });
      expect(total.modelUsd, group).toBeCloseTo(UNIT_MODEL, 10);
      expect(total.totalUsd, group).toBeCloseTo(UNIT_MODEL + UNIT_SANDBOX, 10);
      expect(total.runs, group).toBe(3);
      expect(total.sandboxMs, group).toBe(HOUR + HOUR / 4 + 2 * HOUR);
      expect(total.failedUsd, group).toBeCloseTo(0.3333 + 0.37 / 4, 10);
      expect(total.totalUsd, group).toBeLessThan(org.total.totalUsd);
      // The rows add up to the figures above them, and leave out her own run and her own team outside the unit.
      expect(totalUsage(rows).totalUsd, group).toBeCloseTo(total.totalUsd, 10);
      expect(rows.map((r) => r.name).join(), group).not.toMatch(/Fraud|Risk|Platform|CC-PLAT|No team|Outside a run|fraud|platform|sandbox|Rita|Olga|Vera/);
    }
  });

  it("charts the unit's daily spend only", async () => {
    const { runIds } = await loadBreakdown({ month: MONTH, group: "teams", me: vera, everyone: false, scope: "units", now: NOW });
    const days = await loadDailySpend({ from, to, runIds });
    expect(days.map((d) => d.day)).toEqual(["2026-11-12"]);
    expect(days[0]!.costUsd).toBeCloseTo(UNIT_MODEL, 10);
    const all = await loadDailySpend({ from, to });
    expect(all.reduce((n, d) => n + d.costUsd, 0)).toBeCloseTo(UNIT_MODEL + 7.7777 + 0.0003 + 4.5 + 0.9 + 0.6 + 0.4567, 10);
    const none = await loadBreakdown({ month: MONTH, group: "teams", me: { ...vera, adminOf: [], adminTeams: [] }, everyone: false, scope: "units", now: NOW });
    expect(await loadDailySpend({ from, to, runIds: none.runIds })).toEqual([]);
  });

  it("lists the budgets of the unit's teams and providers, never the organization's or another unit's", () => {
    const budgets = [
      { id: "org", scope: "org", scopeId: null },
      { id: "checkout", scope: "team", scopeId: id.checkout },
      { id: "fraud", scope: "team", scopeId: id.fraud },
      { id: "platform", scope: "team", scopeId: id.platform },
      { id: "p-org", scope: "provider", scopeId: owns.org.provider },
      { id: "p-pay", scope: "provider", scopeId: owns.payments.provider },
      { id: "p-risk", scope: "provider", scopeId: owns.risk.provider },
    ];
    const providerUnit = new Map<string, string | null>([[owns.org.provider, null], [owns.payments.provider, id.payments], [owns.risk.provider, id.risk]]);
    const seesUnit = (u: string | null) => !u || u === id.payments;
    const ids = (me: Me, scope: "organization" | "units", everyone = false) => budgetsFor(budgets, { me, scope, everyone, providerUnit, seesUnit }).map((b) => b.id);
    expect(ids(vera, "units")).toEqual(["checkout", "p-pay"]);
    // With View usage nothing changed: the organization's, their teams' and what they may see.
    expect(ids(pat, "organization")).toEqual(["org", "checkout", "p-org", "p-pay"]);
    expect(ids(owner, "organization", true)).toEqual(budgets.map((b) => b.id));
  });
});

describe("the monthly chargeback", () => {
  it("covers the organization for people who manage budgets, a unit for its admins, and nothing for others", () => {
    expect(chargebackScope(owner)).toBe("organization");
    expect(chargebackScope(pat)).toBe("units");
    expect(chargebackScope(mel)).toBeNull();
  });

  it("adds up to the Usage page's total, however Usage is grouped", async () => {
    const report = await loadChargeback({ month: MONTH, me: owner, scope: "organization", now: NOW });
    const model = 1.2345 + 0.1 + 0.3333 + 2.0001 + 7.7777 + 0.0003 + 4.5 + 0.9 + 0.6 + 0.4567 + 0.0101;
    const sandbox = 0.37 + 0.37 / 4 + 1.1 / 8 + 0.2;
    expect(report.total.totalUsd).toBeCloseTo(model + sandbox, 10);
    for (const { key: group } of GROUPS) {
      const usage = await loadBreakdown({ month: MONTH, group, me: owner, everyone: true, now: NOW });
      // The page's key figure, and the sum of the rows it shows under it.
      expect(report.total.totalUsd, group).toBe(usage.total.totalUsd);
      expect(totalUsage(usage.rows).totalUsd, group).toBeCloseTo(report.total.totalUsd, 10);
      expect(report.total.runs, group).toBe(usage.total.runs);
      expect(report.total.sandboxMs, group).toBe(usage.total.sandboxMs);
    }
    expect(report.rows.reduce((n, r) => n + r.totalUsd, 0)).toBeCloseTo(report.total.totalUsd, 10);
  });

  it("charges each team to its own cost centre, else its unit's, and leaves nothing out", async () => {
    const report = await loadChargeback({ month: MONTH, me: owner, scope: "organization", now: NOW });
    const lines = Object.fromEntries(report.rows.map((r) => [r.team, { costCentre: r.costCentre, unit: r.unit }]));
    expect(lines).toEqual({
      Checkout: { costCentre: "CC-CHK", unit: "Payments" },
      Ledger: { costCentre: "CC-PAY", unit: "Payments" },
      Fraud: { costCentre: null, unit: "Risk" },
      Platform: { costCentre: "CC-PLAT", unit: null },
      "No team": { costCentre: null, unit: null },
      "Outside a run": { costCentre: null, unit: null },
    });
  });

  it("writes the same figures to the CSV and the API, with a TOTAL line that is the sum of the lines", async () => {
    const report = await loadChargeback({ month: MONTH, me: owner, scope: "organization", now: NOW });
    const usage = await loadBreakdown({ month: MONTH, group: "teams", me: owner, everyone: true, now: NOW });
    const csv = chargebackCsv(report.month, report).trim().split(/\r?\n/).map((l) => l.split(","));
    expect(csv[0]).toEqual(["Month", "Cost centre", "Business unit", "Team", "Runs", "Model spend (USD)", "Sandbox hours", "Sandbox cost (USD)", "Total (USD)"]);
    const [total, ...lines] = [csv.at(-1)!, ...csv.slice(1, -1)];
    expect(total.slice(0, 4)).toEqual([MONTH, "TOTAL", "", ""]);
    expect(Number(total.at(-1))).toBeCloseTo(usage.total.totalUsd, 4);
    expect(lines.reduce((n, l) => n + Number(l.at(-1)), 0)).toBeCloseTo(usage.total.totalUsd, 3);
    const json = chargebackJson(report.month, report);
    expect(json.total.totalUsd).toBe(usage.total.totalUsd);
    expect(json.rows.find((r) => r.team === "Ledger")).toMatchObject({ costCentre: "CC-PAY", businessUnit: "Payments", runs: 1 });
  });

  it("gives a unit's admin their unit's lines only, with their own total", async () => {
    const report = await loadChargeback({ month: MONTH, me: pat, scope: "units", now: NOW });
    expect(report.rows.map((r) => r.team).sort()).toEqual(["Checkout", "Ledger"]);
    expect(report.total.totalUsd).toBeCloseTo(report.rows.reduce((n, r) => n + r.totalUsd, 0), 10);
    expect(chargebackCsv(report.month, report)).not.toMatch(/Fraud|Risk|Platform|CC-PLAT|No team|Outside a run/);
    expect((await loadChargeback({ month: MONTH, me: rita, scope: "units", now: NOW })).rows.map((r) => r.team)).toEqual(["Fraud"]);
  });
});

describe("a closed month (gustwork#224)", () => {
  const report = async (me: Me = owner, scope: "organization" | "units" = "organization") => {
    const r = await loadChargeback({ month: MONTH, me, scope, now: NOW });
    return { csv: chargebackCsv(r.month, r), closed: r.closed, teams: r.rows.map((l) => l.team) };
  };
  const byUnit = async () => (await loadBreakdown({ month: MONTH, group: "units", me: owner, everyone: true, now: NOW })).rows.map((g) => [g.name, g.totalUsd]);

  it("keeps its chargeback when a team moves to another unit and cost centres change after it closed", async () => {
    const before = await report();
    const unitsBefore = await byUnit();
    expect(before.closed).toBe(false);
    expect(await closeMonth(scoped, MONTH, null, NOW)).toBeGreaterThan(0);
    expect(await report()).toEqual({ ...before, closed: true });

    // A reorganisation in December: Ledger moves from Payments to Risk, Checkout and Payments change cost centres, Platform is renamed.
    await system.update(s.teams).set({ unitId: id.risk }).where(eq(s.teams.id, id.ledger));
    await system.update(s.teams).set({ costCentre: "CC-NEW" }).where(eq(s.teams.id, id.checkout));
    await system.update(s.businessUnits).set({ costCentre: "CC-MONEY" }).where(eq(s.businessUnits.id, id.payments));
    await system.update(s.teams).set({ name: "Platform Core" }).where(eq(s.teams.id, id.platform));

    const after = await report();
    expect(after.csv).toBe(before.csv);
    expect(await byUnit()).toEqual(unitsBefore);
    // The unit's admins see the month as it was charged: Ledger is still Payments' in November, not Risk's.
    expect((await report(pat, "units")).teams.sort()).toEqual(["Checkout", "Ledger"]);
    expect((await report(rita, "units")).teams).toEqual(["Fraud"]);
    // The daily chart follows the same frozen unit as the figures above it: Ledger's November spend stays in Payments' chart.
    // The admins as the page sees them now, after the move (Rita's units' teams include Ledger today).
    const now = (await Promise.all([pat.id, rita.id].map((u) => actorFor(u)))) as [Me, Me];
    expect(now[1].adminTeams).toContain(id.ledger);
    for (const admin of now) {
      const b = await loadBreakdown({ month: MONTH, group: "teams", me: admin, everyone: false, scope: "units", now: NOW });
      const days = await loadDailySpend({ from: b.from, to: b.to, runIds: b.runIds });
      expect(days.reduce((n, d) => n + d.costUsd, 0), admin.name).toBeCloseTo(b.total.modelUsd, 10);
    }
  });

  it("follows things as they are set up now once reopened, and freezes them again when closed again", async () => {
    expect(await reopenMonth(scoped, MONTH, owner.id, NOW)).toBe(true);
    expect(await reopenMonth(scoped, MONTH, owner.id, NOW)).toBe(false);
    const reopened = await loadChargeback({ month: MONTH, me: owner, scope: "organization", now: NOW });
    expect(reopened.closed).toBe(false);
    const lines = Object.fromEntries(reopened.rows.map((r) => [r.team, { costCentre: r.costCentre, unit: r.unit }]));
    expect(lines).toMatchObject({ Ledger: { costCentre: null, unit: "Risk" }, Checkout: { costCentre: "CC-NEW", unit: "Payments" }, "Platform Core": { costCentre: "CC-PLAT", unit: null } });

    await closeMonth(scoped, MONTH, owner.id, NOW);
    await system.update(s.teams).set({ unitId: id.payments }).where(eq(s.teams.id, id.ledger));
    const closedAgain = await loadChargeback({ month: MONTH, me: owner, scope: "organization", now: NOW });
    expect(closedAgain.rows.find((r) => r.team === "Ledger")).toMatchObject({ unit: "Risk", costCentre: null });
    // Totals never move, open or closed.
    expect(closedAgain.total.totalUsd).toBe(reopened.total.totalUsd);
  });
});
