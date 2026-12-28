/**
 * gustwork#217, docs/audit-log.md ("Business unit admins"), against a real Postgres (PGlite with
 * Gustwork's migrations and row-level security), like lib/units.test.ts: a business unit's admin
 * reads their unit's events, and nothing else, on the page, the event page and the export.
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
const { actorFor } = await import("./auth");
const { audit } = await import("./audit");
const { parseAuditFilters } = await import("./audit-filters");
const { auditActors, auditScopeFor, auditScopeWhere, countAuditEvents, listAuditEvents, streamAuditEvents, WHOLE_LOG } = await import("./audit-query");
const { db } = await import("./db");
const { and, eq } = await import("drizzle-orm");

type Me = NonNullable<Awaited<ReturnType<typeof actorFor>>>;
type Scope = NonNullable<Awaited<ReturnType<typeof auditScopeFor>>>;

const id = {} as Record<"payments" | "risk" | "checkout" | "ledger" | "fraud" | "wsCheckout" | "wsFraud" | "wsNoTeam" | "olga" | "pat" | "mel" | "rita" | "fred" | "nora", string>;
let olga: Me, pat: Me, mel: Me, rita: Me;
const filters = parseAuditFilters({});

/** The target names of the events `scope` reads, sorted. */
async function seen(scope: Scope) {
  const r = await listAuditEvents(state.org, filters, scope);
  if ("timedOut" in r) throw new Error("timed out");
  return r.rows.map((e) => e.targetName ?? e.action).sort();
}

beforeAll(async () => {
  state.pg = await migratedPglite();
  const system = pgliteSystemDb(state.pg as PGlite);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  const o = (state.org = org!.id);
  const person = async (name: string, role: string) => (await system.insert(s.users).values({ organizationId: o, name, email: `${name.toLowerCase()}@acme.com`, role }).returning())[0]!.id;
  id.olga = await person("Olga", "owner");
  id.pat = await person("Pat", "member"); // admin of Payments, on none of its teams
  id.mel = await person("Mel", "member"); // on Checkout, in Payments
  id.rita = await person("Rita", "member"); // admin of Risk
  id.fred = await person("Fred", "member"); // on Fraud, in Risk
  id.nora = await person("Nora", "member"); // on no team

  const unit = async (name: string) => (await system.insert(s.businessUnits).values({ organizationId: o, name }).returning())[0]!.id;
  id.payments = await unit("Payments");
  id.risk = await unit("Risk");
  await system.insert(s.businessUnitAdmins).values([
    { organizationId: o, unitId: id.payments, userId: id.pat },
    { organizationId: o, unitId: id.risk, userId: id.rita },
  ]);
  const team = async (name: string, unitId: string | null) => (await system.insert(s.teams).values({ organizationId: o, name, unitId }).returning())[0]!.id;
  id.checkout = await team("Checkout", id.payments);
  id.ledger = await team("Ledger", id.payments);
  id.fraud = await team("Fraud", id.risk);
  await system.insert(s.teamMembers).values([
    { organizationId: o, teamId: id.checkout, userId: id.mel },
    { organizationId: o, teamId: id.fraud, userId: id.fred },
  ]);
  const workspace = async (name: string, teamId: string | null) => (await system.insert(s.workspaces).values({ organizationId: o, name, repo: `acme/${name}`, teamId }).returning())[0]!.id;
  id.wsCheckout = await workspace("checkout", id.checkout);
  id.wsFraud = await workspace("fraud", id.fraud);
  id.wsNoTeam = await workspace("sandbox", null);

  // Written the way the app writes them, so the actor's teams are stored with each event.
  const as = (userId: string, name: string) => ({ id: userId, name, organizationId: o });
  await audit(as(id.mel, "Mel"), { action: "workspace.updated", target: { type: "workspace", id: id.wsNoTeam, name: "by Mel, on a Payments team, elsewhere" } });
  await audit(as(id.fred, "Fred"), { action: "workspace.updated", target: { type: "workspace", id: id.wsFraud, name: "by Fred, in Risk" } });
  await audit(as(id.olga, "Olga"), { action: "team.renamed", target: { type: "team", id: id.ledger, name: "the Ledger team" } });
  await audit(as(id.olga, "Olga"), { action: "unit.updated", target: { type: "unit", id: id.payments, name: "the Payments unit" } });
  await audit(as(id.olga, "Olga"), { action: "workspace.updated", target: { type: "workspace", id: id.wsCheckout, name: "the checkout workspace" } });
  await audit(as(id.olga, "Olga"), { action: "run.cancelled", target: { type: "run", id: id.olga, name: "a run in checkout" }, data: { workspaceId: id.wsCheckout } });
  await audit(as(id.olga, "Olga"), { action: "unit.updated", target: { type: "unit", id: id.risk, name: "the Risk unit" } });
  await audit(as(id.olga, "Olga"), { action: "provider.added", target: { type: "provider", id: id.olga, name: "an organization provider" } });
  await audit(as(id.nora, "Nora"), { action: "workspace.updated", target: { type: "workspace", id: id.wsNoTeam, name: "by Nora, on no team" } });
  await audit(as(id.pat, "Pat"), { action: "chargeback.exported", target: { type: "organization", id: o, name: "Payments' chargeback" }, data: { scope: "units", unitIds: [id.payments], month: "2026-11" } });

  // An owner on one of a unit's teams places a hold on someone in that unit.
  await audit(as(id.mel, "Mel"), { action: "legal_hold.placed", target: { type: "person", id: id.mel, name: "a legal hold" }, data: { kind: "person", reason: "Case 2026-14", workspaceId: id.wsCheckout } });
  await audit(as(id.mel, "Mel"), { action: "legal_hold.released", target: { type: "person", id: id.mel, name: "a released legal hold" }, data: { kind: "person", reason: "Case 2026-14", workspaceId: id.wsCheckout } });

  [olga, pat, mel, rita] = (await Promise.all([id.olga, id.pat, id.mel, id.rita].map((u) => actorFor(u)))) as [Me, Me, Me, Me];
}, 120_000);

const PAYMENTS = ["Payments' chargeback", "a run in checkout", "by Mel, on a Payments team, elsewhere", "the Ledger team", "the Payments unit", "the checkout workspace"].sort();

describe("the audit log of a business unit's admin (gustwork#217)", () => {
  it("is their units' part of the log; View audit log reads all of it; anyone else none", async () => {
    expect(await auditScopeFor(olga)).toEqual(WHOLE_LOG);
    expect(await auditScopeFor(mel)).toBeNull();
    const scope = await auditScopeFor(pat);
    expect(scope).toMatchObject({ kind: "units", unitIds: [id.payments] });
    expect(scope?.kind === "units" && [...scope.teamIds].sort()).toEqual([id.checkout, id.ledger].sort());
    expect(scope?.kind === "units" && scope.workspaceIds).toEqual([id.wsCheckout]);
  });

  it("shows the events of their unit's teams, workspaces and the unit itself, and nothing else", async () => {
    expect(await seen((await auditScopeFor(pat))!)).toEqual(PAYMENTS);
    expect(await seen((await auditScopeFor(rita))!)).toEqual(["by Fred, in Risk", "the Risk unit"]);
    // The organization's events, other units' and those of people on no team are left out.
    expect((await seen(WHOLE_LOG)).length).toBe(12);
  });

  it("leaves out legal holds, which only View audit log shows (gustwork#417)", async () => {
    expect((await seen((await auditScopeFor(pat))!)).filter((t) => t.includes("legal hold"))).toEqual([]);
    expect((await seen(WHOLE_LOG)).filter((t) => t.includes("legal hold"))).toEqual(["a legal hold", "a released legal hold"]);
  });

  it("can't reach another unit's events with a filter", async () => {
    const scope = (await auditScopeFor(pat))!;
    const r = await listAuditEvents(state.org, { ...filters, team: id.fraud }, scope);
    expect("rows" in r && r.rows).toEqual([]);
    const byFred = await listAuditEvents(state.org, { ...filters, q: "Fred" }, scope);
    expect("rows" in byFred && byFred.rows).toEqual([]);
  });

  it("lists only the actors of their own events", async () => {
    const names = (await auditActors(state.org, (await auditScopeFor(pat))!)).map((a) => a.name).sort();
    expect(names).toEqual(["Mel", "Olga", "Pat"]);
  });

  it("opens only their units' events one by one", async () => {
    const scope = (await auditScopeFor(pat))!;
    const [fred] = await db.select({ id: s.auditEvents.id }).from(s.auditEvents).where(eq(s.auditEvents.actorName, "Fred"));
    const open = (eventId: string) => db.select({ id: s.auditEvents.id }).from(s.auditEvents).where(and(eq(s.auditEvents.id, eventId), auditScopeWhere(scope)));
    expect(await open(fred!.id)).toEqual([]);
    const byMel = async (action: string) => (await db.select({ id: s.auditEvents.id }).from(s.auditEvents).where(and(eq(s.auditEvents.actorName, "Mel"), eq(s.auditEvents.action, action))))[0]!;
    const updated = await byMel("workspace.updated");
    expect(await open(updated.id)).toEqual([updated]);
    expect(await open((await byMel("legal_hold.placed")).id)).toEqual([]);
  });

  it("exports their units' events only", async () => {
    const scope = (await auditScopeFor(pat))!;
    const until = new Date(Date.now() + 1000);
    expect(await countAuditEvents(state.org, filters, until, scope)).toBe(PAYMENTS.length);
    const rows = [];
    for await (const e of streamAuditEvents(state.org, filters, until, scope)) rows.push(e.targetName);
    expect(rows.sort()).toEqual(PAYMENTS);
  });
});
