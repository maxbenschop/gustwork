/**
 * Group mappings at sign-in (docs/sign-in.md), against a real Postgres (PGlite with Gustwork's
 * migrations and row-level security, connected as the web app is). The rules themselves are tested
 * in packages/core/test/identity.test.ts; this checks what `syncSignIn` writes.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "" as string, pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ organization: async () => ({ id: state.org }) }));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { and, eq } = await import("drizzle-orm");
const { syncSignIn, resyncProvider } = await import("./identity");
const { db } = await import("./db");

let system: ReturnType<typeof pgliteSystemDb>;
let ids: { provider: string; ana: string; payments: string; platform: string };
const provider = async () => (await system.select().from(s.identityProviders).where(eq(s.identityProviders.id, ids.provider)))[0]!;
const ana = async () => (await system.select().from(s.users).where(eq(s.users.id, ids.ana)))[0]!;
const teamsOfAna = async () =>
  (await system.select().from(s.teamMembers).where(eq(s.teamMembers.userId, ids.ana))).map((m) => ({ teamId: m.teamId, lead: m.lead, managedBy: m.managedBy })).sort((a, b) => a.teamId.localeCompare(b.teamId));
const events = async () => (await system.select().from(s.auditEvents).where(eq(s.auditEvents.organizationId, state.org))).map((e) => e.action).sort();

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
}, 120_000);

beforeEach(async () => {
  await system.delete(s.organizations);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
  const o = org!.id;
  const [p] = await system.insert(s.identityProviders).values({ organizationId: o, name: "Okta", issuer: "https://acme.okta.com", clientId: "c", enabled: true }).returning();
  const [u] = await system.insert(s.users).values({ organizationId: o, name: "Ana", email: "ana@acme.com", role: "member" }).returning();
  const [payments] = await system.insert(s.teams).values({ organizationId: o, name: "Payments" }).returning();
  const [platform] = await system.insert(s.teams).values({ organizationId: o, name: "Platform" }).returning();
  ids = { provider: p!.id, ana: u!.id, payments: payments!.id, platform: platform!.id };
  // Ana was in Payments by hand before Okta's groups mapped it.
  await system.insert(s.teamMembers).values({ organizationId: o, teamId: payments!.id, userId: u!.id });
  await system.insert(s.groupMappings).values([
    { organizationId: o, providerId: p!.id, group: "eng-payments", teamId: payments!.id },
    { organizationId: o, providerId: p!.id, group: "eng-platform", teamId: platform!.id, lead: true },
    { organizationId: o, providerId: p!.id, group: "gustwork-admins", role: "admin" },
  ]);
});

// Each test resets and seeds the database; under a full parallel run that can take a while.
describe("syncSignIn", { timeout: 30_000 }, () => {
  it("applies the groups in the ID token, takes over a hand-made membership, and audits each change", async () => {
    const r = await syncSignIn(await provider(), { id: ids.ana }, { groups: ["eng-payments", "ENG-PLATFORM", "gustwork-admins", "unrelated"] });
    expect(r).toEqual({ ok: true, groups: ["eng-payments", "ENG-PLATFORM", "gustwork-admins", "unrelated"] });
    expect(await teamsOfAna()).toEqual(
      [
        { teamId: ids.payments, lead: false, managedBy: ids.provider },
        { teamId: ids.platform, lead: true, managedBy: ids.provider },
      ].sort((a, b) => a.teamId.localeCompare(b.teamId)),
    );
    expect(await ana()).toMatchObject({ role: "admin", roleManagedBy: ids.provider, identityProviderId: ids.provider, idpGroups: ["eng-payments", "ENG-PLATFORM", "gustwork-admins", "unrelated"] });
    expect(await events()).toEqual(["sso.role_changed", "sso.team_joined", "sso.team_managed"]);
    const [joined] = await system.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, state.org), eq(s.auditEvents.action, "sso.team_joined")));
    expect(joined).toMatchObject({ summary: "Ana joined Platform as lead via Okta", actorId: ids.ana, source: "sso", targetId: ids.ana });
  });

  it("removes mapped teams and the mapped role at the next sign-in without the groups, and leaves the rest alone", async () => {
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["eng-payments", "gustwork-admins"] });
    const [other] = await system.insert(s.teams).values({ organizationId: state.org, name: "Design" }).returning();
    await system.insert(s.teamMembers).values({ organizationId: state.org, teamId: other!.id, userId: ids.ana });
    await syncSignIn(await provider(), { id: ids.ana }, {});
    expect(await teamsOfAna()).toEqual([{ teamId: other!.id, lead: false, managedBy: null }]);
    expect(await ana()).toMatchObject({ role: "member", roleManagedBy: null, idpGroups: [] });
  });

  it("fails closed when Entra ID leaves the groups out (overage), and says why", async () => {
    await system.update(s.identityProviders).set({ groupsFrom: "entra" }).where(eq(s.identityProviders.id, ids.provider));
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["eng-payments", "gustwork-admins"] });
    expect(await ana()).toMatchObject({ role: "admin" });
    const r = await syncSignIn(await provider(), { id: ids.ana }, { hasgroups: true });
    expect(r.ok).toBe(false);
    expect(await teamsOfAna()).toEqual([]);
    expect(await ana()).toMatchObject({ role: "member", roleManagedBy: null });
    expect(await events()).toContain("sso.groups_unreadable");
  });

  it("never changes an owner's role", async () => {
    await system.update(s.users).set({ role: "owner" }).where(eq(s.users.id, ids.ana));
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["gustwork-admins"] });
    expect(await ana()).toMatchObject({ role: "owner", roleManagedBy: null });
  });

  it("re-applies a changed rule right away to people whose groups it knows", async () => {
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["eng-payments"] });
    await system.delete(s.groupMappings).where(eq(s.groupMappings.group, "eng-payments"));
    const admin = { id: ids.ana, name: "Ana", organizationId: state.org };
    const p = await provider();
    await db.transaction((tx) => resyncProvider(tx, p, admin, "mapping removed"));
    expect(await teamsOfAna()).toEqual([]);
  });
});

describe("business unit admins from groups (gustwork#219)", { timeout: 30_000 }, () => {
  let unit: string;
  const flagsOfAna = async () => (await system.select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, ids.ana))).map((a) => ({ unitId: a.unitId, managedBy: a.managedBy }));
  beforeEach(async () => {
    const [u] = await system.insert(s.businessUnits).values({ organizationId: state.org, name: "Fintech" }).returning();
    unit = u!.id;
    await system.insert(s.groupMappings).values([
      { organizationId: state.org, providerId: ids.provider, group: "fintech-admins", unitId: unit },
      { organizationId: state.org, providerId: ids.provider, group: "fintech-leads", unitId: unit },
    ]);
  });

  it("makes someone in a mapped group an admin at sign-in, audited as SSO, and removes the flag when they leave it", async () => {
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["fintech-leads"] });
    expect(await flagsOfAna()).toEqual([{ unitId: unit, managedBy: ids.provider }]);
    const [added] = await system.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, state.org), eq(s.auditEvents.action, "sso.unit_admin_added")));
    expect(added).toMatchObject({ summary: "Ana became an admin of Fintech via Okta", source: "sso", targetId: ids.ana });
    expect(added!.data).toMatchObject({ unitIds: [unit] });

    await syncSignIn(await provider(), { id: ids.ana }, { groups: [] });
    expect(await flagsOfAna()).toEqual([]);
    expect(await events()).toContain("sso.unit_admin_removed");
  });

  it("fails closed on group overage: mapped admin flags go, others stay", async () => {
    await system.update(s.identityProviders).set({ groupsFrom: "entra" }).where(eq(s.identityProviders.id, ids.provider));
    const [other] = await system.insert(s.businessUnits).values({ organizationId: state.org, name: "Retail" }).returning();
    await system.insert(s.businessUnitAdmins).values({ organizationId: state.org, unitId: other!.id, userId: ids.ana });
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["fintech-admins"] });
    expect(await flagsOfAna()).toHaveLength(2);
    await syncSignIn(await provider(), { id: ids.ana }, { hasgroups: true });
    expect(await flagsOfAna()).toEqual([{ unitId: other!.id, managedBy: null }]);
  });

  it("removes the flags when the mapping is removed", async () => {
    await syncSignIn(await provider(), { id: ids.ana }, { groups: ["fintech-admins"] });
    await system.delete(s.groupMappings).where(eq(s.groupMappings.unitId, unit));
    const p = await provider();
    await db.transaction((tx) => resyncProvider(tx, p, { id: ids.ana, name: "Ana", organizationId: state.org }, "mapping removed"));
    expect(await flagsOfAna()).toEqual([]);
  });
});
