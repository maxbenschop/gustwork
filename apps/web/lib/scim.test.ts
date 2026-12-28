/**
 * SCIM provisioning (docs/sign-in.md, "SCIM provisioning") against a real Postgres: PGlite with
 * Gustwork's migrations and row-level security, connected as the web app is. The protocol pieces
 * (filters, PATCH) are tested in packages/core/test/scim.test.ts; this checks what the endpoints
 * write: accounts, deprovisioning, and groups feeding group mappings. Payloads are shaped like
 * Okta's and Entra ID's.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "" as string, pg: null as unknown, enqueued: [] as string[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", () => ({ organization: async () => ({ id: state.org }) }));
vi.mock("@/lib/queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { and, eq } = await import("drizzle-orm");
const { ScimError } = await import("@gustwork/core");
const scim = await import("./scim");

let system: ReturnType<typeof pgliteSystemDb>;
let ids: { provider: string; owner: string; payments: string };
const ctx = async (): Promise<import("./scim").ScimContext> => ({ provider: (await system.select().from(s.identityProviders).where(eq(s.identityProviders.id, ids.provider)))[0]!, tokenId: "t", base: "https://g.acme.com" });
const userRow = async (id: string) => (await system.select().from(s.users).where(eq(s.users.id, id)))[0]!;
const actions = async () => (await system.select().from(s.auditEvents).where(eq(s.auditEvents.organizationId, state.org))).map((e) => e.action).sort();
const scimError = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ScimError);
  return e as InstanceType<typeof ScimError>;
};

const oktaUser = (email: string, over: Record<string, unknown> = {}) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
  userName: email,
  name: { givenName: "Kim", familyName: "Park" },
  emails: [{ primary: true, value: email, type: "work" }],
  displayName: "Kim Park",
  externalId: `00u-${email}`,
  groups: [],
  active: true,
  ...over,
});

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
  const [p] = await system
    .insert(s.identityProviders)
    .values({ organizationId: o, name: "Okta", kind: "saml", issuer: "http://www.okta.com/x", clientId: "", enabled: true, groupsFrom: "scim", domainRoles: [{ domain: "contractors.acme.com", role: "viewer" }] })
    .returning();
  const [owner] = await system.insert(s.users).values({ organizationId: o, name: "Olu", email: "olu@acme.com", role: "owner" }).returning();
  const [payments] = await system.insert(s.teams).values({ organizationId: o, name: "Payments" }).returning();
  await system.insert(s.groupMappings).values([
    { organizationId: o, providerId: p!.id, group: "eng-payments", teamId: payments!.id },
    { organizationId: o, providerId: p!.id, group: "gustwork-admins", role: "admin" },
  ]);
  ids = { provider: p!.id, owner: owner!.id, payments: payments!.id };
});

describe("SCIM users", { timeout: 30_000 }, () => {
  it("creates a person from an Okta user, with their domain's fallback role, and audits it as the provider", async () => {
    const r = await scim.createUser(await ctx(), oktaUser("kim@contractors.acme.com"));
    expect(r).toMatchObject({ userName: "kim@contractors.acme.com", active: true, externalId: "00u-kim@contractors.acme.com", name: { givenName: "Kim", familyName: "Park" } });
    expect(await userRow(r.id)).toMatchObject({ name: "Kim Park", email: "kim@contractors.acme.com", role: "viewer", status: "active", scimProviderId: ids.provider });
    const [e] = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "scim.user_created"));
    expect(e).toMatchObject({ actorName: "Okta (SCIM)", actorKind: "system", source: "scim", summary: "Okta added Kim Park as viewer" });
  });

  it("answers a second create with 409, and finds people by userName, externalId or email", async () => {
    const c = await ctx();
    const r = await scim.createUser(c, oktaUser("kim@acme.com"));
    expect((await scimError(scim.createUser(c, oktaUser("KIM@acme.com")))).status).toBe(409);
    const page = { startIndex: 1, count: 100 };
    expect((await scim.listUsers(c, 'userName eq "Kim@Acme.com"', page)).Resources.map((u) => (u as { id: string }).id)).toEqual([r.id]);
    expect((await scim.listUsers(c, 'externalId eq "00u-kim@acme.com"', page)).totalResults).toBe(1);
    expect(await scim.listUsers(c, 'userName eq "nobody@acme.com"', page)).toMatchObject({ totalResults: 0, Resources: [] });
    expect((await scim.listUsers(c, null, page)).totalResults).toBe(2);
    expect((await scimError(scim.getUser(c, "not-a-uuid"))).status).toBe(404);
  });

  it("links an account that already exists (an invited person) instead of making a second one", async () => {
    const [sam] = await system.insert(s.users).values({ organizationId: state.org, name: "Sam", email: "sam@acme.com", role: "admin" }).returning();
    const r = await scim.createUser(await ctx(), oktaUser("sam@acme.com", { name: { givenName: "Sam", familyName: "Lee" }, displayName: "Sam Lee" }));
    expect(r.id).toBe(sam!.id);
    expect(await userRow(sam!.id)).toMatchObject({ name: "Sam Lee", role: "admin", scimProviderId: ids.provider });
    expect(await actions()).toEqual(["scim.user_linked"]);
  });

  it("deprovisions on Okta's deactivate: sessions, CLI tokens and teams go at once; reactivating brings them back in", async () => {
    const c = await ctx();
    const r = await scim.createUser(c, oktaUser("kim@acme.com"));
    await system.insert(s.authSessions).values({ organizationId: state.org, userId: r.id, tokenHash: "h1", expiresAt: new Date(Date.now() + 86_400_000) });
    await system.insert(s.apiTokens).values({ organizationId: state.org, userId: r.id, name: "laptop", tokenHash: "h2" });
    await system.insert(s.teamMembers).values({ organizationId: state.org, teamId: ids.payments, userId: r.id });

    const off = await scim.patchUser(c, r.id, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", value: { active: false } }] });
    expect(off.active).toBe(false);
    expect(await userRow(r.id)).toMatchObject({ status: "removed" });
    expect(await system.select().from(s.authSessions).where(eq(s.authSessions.userId, r.id))).toEqual([]);
    expect((await system.select().from(s.apiTokens).where(eq(s.apiTokens.userId, r.id)))[0]!.revokedAt).not.toBeNull();
    expect(await system.select().from(s.teamMembers).where(eq(s.teamMembers.userId, r.id))).toEqual([]);
    const [e] = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "scim.user_deprovisioned"));
    expect(e!.summary).toBe("Okta deactivated Kim Park: 1 session and 1 CLI login revoked, 1 team left, runs left to finish");
    // Still visible to the IdP, as inactive.
    expect((await scim.getUser(c, r.id)).active).toBe(false);

    const on = await scim.patchUser(c, r.id, { Operations: [{ op: "Replace", path: "active", value: "True" }] });
    expect(on.active).toBe(true);
    expect(await userRow(r.id)).toMatchObject({ status: "active" });
  });

  it("drops their business unit admin flags on deactivate and delete, and reactivating doesn't bring them back", async () => {
    const c = await ctx();
    const [unit] = await system.insert(s.businessUnits).values({ organizationId: state.org, name: "Payments" }).returning();
    const kim = await scim.createUser(c, oktaUser("kim@acme.com"));
    const lee = await scim.createUser(c, oktaUser("lee@acme.com", { displayName: "Lee Wu", name: { givenName: "Lee", familyName: "Wu" } }));
    await system.insert(s.businessUnitAdmins).values([
      { organizationId: state.org, unitId: unit!.id, userId: kim.id },
      { organizationId: state.org, unitId: unit!.id, userId: lee.id },
    ]);
    const flags = async (userId: string) => system.select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, userId));

    await scim.patchUser(c, kim.id, { Operations: [{ op: "replace", path: "active", value: false }] });
    expect(await flags(kim.id)).toEqual([]);
    const [e] = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "scim.user_deprovisioned"));
    expect(e!.data).toMatchObject({ unitAdmins: 1 });
    expect(e!.summary).toBe("Okta deactivated Kim Park: 0 sessions and 0 CLI logins revoked, 0 teams left, 1 business unit admin flag removed, runs left to finish");

    await scim.patchUser(c, kim.id, { Operations: [{ op: "replace", path: "active", value: true }] });
    expect(await userRow(kim.id)).toMatchObject({ status: "active" });
    expect(await flags(kim.id)).toEqual([]);

    await scim.deleteUser(c, lee.id);
    expect(await flags(lee.id)).toEqual([]);
  });

  it("reactivating someone who was removed by hand drops the teams and unit admin flags that removal kept (#187)", async () => {
    const c = await ctx();
    const [unit] = await system.insert(s.businessUnits).values({ organizationId: state.org, name: "Payments" }).returning();
    const kim = await scim.createUser(c, oktaUser("kim@acme.com"));
    await system.insert(s.teamMembers).values({ organizationId: state.org, teamId: ids.payments, userId: kim.id });
    await system.insert(s.businessUnitAdmins).values({ organizationId: state.org, unitId: unit!.id, userId: kim.id });
    // What "Remove" in Admin → People leaves behind: the row is removed, teams and flags stay for a Restore.
    await system.update(s.users).set({ status: "removed", removedAt: new Date() }).where(eq(s.users.id, kim.id));

    // Deactivating over SCIM finds nothing to do, so the reactivation has to clear them.
    await scim.patchUser(c, kim.id, { Operations: [{ op: "replace", path: "active", value: false }] });
    await scim.patchUser(c, kim.id, { Operations: [{ op: "replace", path: "active", value: true }] });
    expect(await userRow(kim.id)).toMatchObject({ status: "active" });
    expect(await system.select().from(s.teamMembers).where(eq(s.teamMembers.userId, kim.id))).toEqual([]);
    expect(await system.select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, kim.id))).toEqual([]);
    const [e] = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "scim.user_reactivated"));
    expect(e!.data).toMatchObject({ formerTeams: 1, formerUnitAdmins: 1 });
  });

  it("cancels their runs when the organization says so", async () => {
    await system.update(s.organizations).set({ deprovisionRuns: "cancel" }).where(eq(s.organizations.id, state.org));
    const c = await ctx();
    const r = await scim.createUser(c, oktaUser("kim@acme.com"));
    const [ws] = await system.insert(s.workspaces).values({ organizationId: state.org, name: "web", repo: "acme/web" }).returning();
    const [run] = await system.insert(s.runs).values({ organizationId: state.org, workspaceId: ws!.id, blueprint: "plan", model: "m", harness: "h", createdBy: r.id, status: "running" }).returning();
    await scim.replaceUser(c, r.id, oktaUser("kim@acme.com", { active: false }));
    expect((await system.select().from(s.runs).where(eq(s.runs.id, run!.id)))[0]).toMatchObject({ status: "cancelled", error: "Cancelled by Okta (SCIM) when Kim Park was removed from the organization." });
  });

  it("hands back a run they had taken over at once, with a note for the agent", async () => {
    const c = await ctx();
    const r = await scim.createUser(c, oktaUser("kim@acme.com"));
    const [ws] = await system.insert(s.workspaces).values({ organizationId: state.org, name: "web", repo: "acme/web" }).returning();
    // Someone else's run, so cancelling Kim's runs wouldn't end it.
    const [run] = await system.insert(s.runs).values({ organizationId: state.org, workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "h", createdBy: ids.owner, status: "taken_over" }).returning();
    const [open] = await system.insert(s.takeovers).values({ organizationId: state.org, runId: run!.id, userId: r.id, userName: "Kim Park", startedAt: new Date() }).returning();

    await scim.patchUser(c, r.id, { Operations: [{ op: "replace", path: "active", value: false }] });
    const [t] = await system.select().from(s.takeovers).where(eq(s.takeovers.id, open!.id));
    expect(t!.handedBackAt).not.toBeNull();
    expect(t!.note).toBe("Handed back automatically: Kim Park was removed from the organization by Okta (SCIM). What they changed in the sandbox may be unfinished.");
    const [e] = await system.select().from(s.auditEvents).where(eq(s.auditEvents.action, "scim.user_deprovisioned"));
    expect(e!.data).toMatchObject({ takeoversHandedBack: 1 });
  });

  it("never deprovisions the last owner, and leaves people another provider provisions alone", async () => {
    const c = await ctx();
    const e = await scimError(scim.patchUser(c, ids.owner, { Operations: [{ op: "replace", path: "active", value: false }] }));
    expect(e).toMatchObject({ status: 400, scimType: "mutability" });
    const [other] = await system.insert(s.identityProviders).values({ organizationId: state.org, name: "Entra", issuer: "x", clientId: "" }).returning();
    const [ana] = await system.insert(s.users).values({ organizationId: state.org, name: "Ana", email: "ana@acme.com", scimProviderId: other!.id }).returning();
    expect((await scimError(scim.patchUser(c, ana!.id, { Operations: [{ op: "replace", path: "active", value: false }] }))).status).toBe(409);
  });

  it("keeps one owner when the IdP deactivates both owners at once", async () => {
    // PGlite runs one transaction at a time, so this can't reproduce the race; the advisory lock in
    // lastOwner is what serialises the two on Postgres. It pins down the outcome either way.
    const c = await ctx();
    const [second] = await system.insert(s.users).values({ organizationId: state.org, name: "Bea", email: "bea@acme.com", role: "owner" }).returning();
    const off = { Operations: [{ op: "replace", path: "active", value: false }] };
    const results = await Promise.allSettled([scim.patchUser(c, ids.owner, off), scim.patchUser(c, second!.id, off)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const owners = await system.select().from(s.users).where(and(eq(s.users.organizationId, state.org), eq(s.users.role, "owner"), eq(s.users.status, "active")));
    expect(owners).toHaveLength(1);
  });

  it("forgets a deleted person (404 after), keeping the account as removed", async () => {
    const c = await ctx();
    const r = await scim.createUser(c, oktaUser("kim@acme.com"));
    await scim.deleteUser(c, r.id);
    expect((await scimError(scim.getUser(c, r.id))).status).toBe(404);
    expect(await userRow(r.id)).toMatchObject({ status: "removed", scimProviderId: null });
  });
});

describe("SCIM groups", { timeout: 30_000 }, () => {
  it("feeds group mappings at once: joining a pushed group adds the team and role, leaving it removes them", async () => {
    const c = await ctx();
    const kim = await scim.createUser(c, oktaUser("kim@acme.com"));
    const g = await scim.createGroup(c, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "eng-payments", members: [{ value: kim.id }] });
    const teams = async () => (await system.select().from(s.teamMembers).where(eq(s.teamMembers.userId, kim.id))).map((m) => ({ teamId: m.teamId, managedBy: m.managedBy }));
    expect(await teams()).toEqual([{ teamId: ids.payments, managedBy: ids.provider }]);
    expect(g.members).toEqual([{ value: kim.id, display: "Kim Park", $ref: `https://g.acme.com/scim/v2/Users/${kim.id}` }]);

    const admins = await scim.createGroup(c, { displayName: "gustwork-admins", members: [] });
    await scim.patchGroup(c, admins.id, { Operations: [{ op: "add", path: "members", value: [{ value: kim.id }] }] });
    expect(await userRow(kim.id)).toMatchObject({ role: "admin", roleManagedBy: ids.provider, idpGroups: expect.arrayContaining(["eng-payments", "gustwork-admins"]) });

    await scim.patchGroup(c, g.id, { Operations: [{ op: "remove", path: `members[value eq "${kim.id}"]` }] });
    expect(await teams()).toEqual([]);
    await scim.deleteGroup(c, admins.id);
    expect(await userRow(kim.id)).toMatchObject({ role: "member", roleManagedBy: null });
    const sources = (await system.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, state.org), eq(s.auditEvents.action, "sso.team_joined")))).map((e) => e.source);
    expect(sources).toEqual(["scim"]);
  });

  it("makes members of a mapped group business unit admins at once, and removes the flag when they leave it (gustwork#219)", async () => {
    const c = await ctx();
    const [unit] = await system.insert(s.businessUnits).values({ organizationId: state.org, name: "Fintech" }).returning();
    await system.insert(s.groupMappings).values({ organizationId: state.org, providerId: ids.provider, group: "fintech-admins", unitId: unit!.id });
    const kim = await scim.createUser(c, oktaUser("kim@acme.com"));
    const flags = async () => (await system.select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.userId, kim.id))).map((a) => ({ unitId: a.unitId, managedBy: a.managedBy }));
    const g = await scim.createGroup(c, { displayName: "fintech-admins", members: [{ value: kim.id }] });
    expect(await flags()).toEqual([{ unitId: unit!.id, managedBy: ids.provider }]);
    const [added] = await system.select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, state.org), eq(s.auditEvents.action, "sso.unit_admin_added")));
    expect(added).toMatchObject({ source: "scim" });
    await scim.patchGroup(c, g.id, { Operations: [{ op: "remove", path: `members[value eq "${kim.id}"]` }] });
    expect(await flags()).toEqual([]);
  });

  it("filters by displayName, leaves members out when asked, and refuses a duplicate name", async () => {
    const c = await ctx();
    await scim.createGroup(c, { displayName: "eng-payments" });
    const page = { startIndex: 1, count: 100 };
    const list = await scim.listGroups(c, 'displayName eq "ENG-PAYMENTS"', page, false);
    expect(list.totalResults).toBe(1);
    expect(list.Resources[0]).not.toHaveProperty("members");
    expect((await scimError(scim.createGroup(c, { displayName: "Eng-Payments" }))).status).toBe(409);
  });
});
