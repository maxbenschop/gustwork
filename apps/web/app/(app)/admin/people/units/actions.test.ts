/**
 * People > Business units (HALL-151): who may change a unit, that the change lands, and the audit
 * event it writes. Against a real Postgres (PGlite with Gustwork's migrations and row-level security)
 * with the app's own permission checks, run as a signed-in person (test/admin-actions.ts).
 * Hand edits on units whose admins follow identity provider groups are in admins.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());

const { audited, auditRows, expectForbidden, form, harness, notAudited, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { eq } = await import("drizzle-orm");
const units = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>;
let acme: Seed["acme"];
let globex: Seed["globex"];
let unit: { id: string; name: string };
let team: { id: string; name: string };

const unitRow = async (id = unit.id) => (await system().select().from(s.businessUnits).where(eq(s.businessUnits.id, id)))[0];
const teamRow = async (id = team.id) => (await system().select().from(s.teams).where(eq(s.teams.id, id)))[0]!;
const unitAdmins = async () => (await system().select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.unitId, unit.id))).map((a) => a.userId);

/** Someone whose custom role holds "Manage members and roles" and nothing else. */
async function peopleManager() {
  const [role] = await system().insert(s.roles).values({ organizationId: acme.org.id, name: "HR", basedOn: "viewer", permissions: ["manage_members"] }).returning();
  const [hana] = await system().insert(s.users).values({ organizationId: acme.org.id, name: "Hana", email: "hana@acme.test", role: role!.id }).returning();
  return hana!;
}

beforeAll(startDb, 120_000);

beforeEach(async () => {
  ({ acme, globex } = await resetDb());
  unit = (await system().insert(s.businessUnits).values({ organizationId: acme.org.id, name: "Payments" }).returning())[0]!;
  team = (await system().insert(s.teams).values({ organizationId: acme.org.id, name: "Checkout" }).returning())[0]!;
});

describe("business unit actions", { timeout: 30_000 }, () => {
  describe("createUnit", () => {
    it("refuses a member, records the refusal and creates nothing", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.createUnit(form({ name: "Lending" })), "manage_members");
      expect(await system().select().from(s.businessUnits).where(eq(s.businessUnits.name, "Lending"))).toEqual([]);
      await notAudited("unit.created");
    });

    it("creates the unit for an admin and audits it", async () => {
      await signInAs(acme.admin);
      await expect(units.createUnit(form({ name: "Lending", costCentre: "CC-7" }))).rejects.toThrow(/NEXT_REDIRECT \/admin\/people\/units\//);
      const [created] = await system().select().from(s.businessUnits).where(eq(s.businessUnits.name, "Lending"));
      expect(created).toMatchObject({ organizationId: acme.org.id, costCentre: "CC-7" });
      const row = await audited("unit.created", acme.admin);
      expect(row).toMatchObject({ targetType: "unit", targetId: created!.id, targetName: "Lending", data: { costCentre: "CC-7" } });
    });

    it("turns away someone signed in to another organization", async () => {
      await signInAs(globex.owner);
      await expect(units.createUnit(form({ name: "Lending" }))).rejects.toThrow(/NEXT_REDIRECT \/sign-in/);
      expect(await system().select().from(s.businessUnits).where(eq(s.businessUnits.name, "Lending"))).toEqual([]);
    });
  });

  describe("updateUnit", () => {
    it("refuses a viewer", async () => {
      await signInAs(acme.viewer);
      await expectForbidden(await units.updateUnit(unit.id, form({ name: "Pay" })), "manage_members");
      expect((await unitRow())!.name).toBe("Payments");
    });

    it("renames the unit and audits the change", async () => {
      await signInAs(acme.admin);
      expect(await units.updateUnit(unit.id, form({ name: "Pay", costCentre: "CC-1" }))).toMatchObject({ ok: true });
      expect(await unitRow()).toMatchObject({ name: "Pay", costCentre: "CC-1" });
      const row = await audited("unit.updated", acme.admin);
      expect(row).toMatchObject({ targetType: "unit", targetId: unit.id, targetName: "Pay" });
      expect(row.changes).toEqual(
        expect.arrayContaining([
          { field: "Name", before: "Payments", after: "Pay" },
          { field: "Cost centre", before: null, after: "CC-1" },
        ]),
      );
    });

    it("doesn't reach another organization's unit", async () => {
      const [theirs] = await system().insert(s.businessUnits).values({ organizationId: globex.org.id, name: "Theirs" }).returning();
      await signInAs(acme.admin);
      expect(await units.updateUnit(theirs!.id, form({ name: "Mine" }))).toMatchObject({ ok: false });
      expect((await unitRow(theirs!.id))!.name).toBe("Theirs");
      await notAudited("unit.updated");
    });
  });

  describe("deleteUnit", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.deleteUnit(unit.id), "manage_members");
      expect(await unitRow()).toBeDefined();
    });

    it("refuses while the unit owns a repository rule, and writes nothing", async () => {
      await system().insert(s.repositoryOwners).values({ organizationId: acme.org.id, unitId: unit.id, pattern: "acme/pay-*" });
      await signInAs(acme.admin);
      const r = await units.deleteUnit(unit.id);
      expect(r).toMatchObject({ ok: false });
      expect(JSON.stringify(r)).toContain("repository rule");
      expect(await unitRow()).toBeDefined();
      await notAudited("unit.deleted");
    });

    it("deletes the unit, keeps its teams and audits it", async () => {
      await system().update(s.teams).set({ unitId: unit.id }).where(eq(s.teams.id, team.id));
      await signInAs(acme.admin);
      await expect(units.deleteUnit(unit.id)).rejects.toThrow("NEXT_REDIRECT /admin/people/units");
      expect(await unitRow()).toBeUndefined();
      expect((await teamRow()).unitId).toBeNull();
      const row = await audited("unit.deleted", acme.admin);
      expect(row).toMatchObject({ targetType: "unit", targetId: unit.id, targetName: "Payments", data: { teams: ["Checkout"] } });
    });
  });

  describe("unit admins", () => {
    it("refuses a member adding an admin", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.addUnitAdmin(unit.id, form({ userId: acme.member.id })), "manage_members");
      expect(await unitAdmins()).toEqual([]);
    });

    it("adds and removes an admin, auditing each", async () => {
      await signInAs(acme.admin);
      expect(await units.addUnitAdmin(unit.id, form({ userId: acme.member.id }))).toMatchObject({ ok: true });
      expect(await unitAdmins()).toEqual([acme.member.id]);
      expect(await audited("unit.admin_added", acme.admin)).toMatchObject({ targetType: "unit", targetId: unit.id, data: { person: acme.member.name, personId: acme.member.id } });
      // Adding them again changes nothing and records nothing.
      expect(await units.addUnitAdmin(unit.id, form({ userId: acme.member.id }))).toMatchObject({ ok: true });
      expect(await auditRows("unit.admin_added")).toHaveLength(1);

      expect(await units.removeUnitAdmin(unit.id, acme.member.id)).toMatchObject({ ok: true });
      expect(await unitAdmins()).toEqual([]);
      expect(await audited("unit.admin_removed", acme.admin)).toMatchObject({ targetId: unit.id, data: { personId: acme.member.id } });
    });

    it("refuses someone who doesn't hold what a unit's admin gets, for themselves and for others", async () => {
      const hana = await peopleManager();
      await signInAs(hana);
      for (const userId of [hana.id, acme.member.id]) {
        const r = await units.addUnitAdmin(unit.id, form({ userId }));
        await expectForbidden(r, "manage_members");
        expect(JSON.stringify(r)).toContain("You can't grant permissions you don't hold: ");
      }
      expect(await unitAdmins()).toEqual([]);
      await notAudited("unit.admin_added");
    });

    it("doesn't make someone from another organization an admin", async () => {
      await signInAs(acme.admin);
      expect(await units.addUnitAdmin(unit.id, form({ userId: globex.member.id }))).toMatchObject({ ok: false });
      expect(await unitAdmins()).toEqual([]);
    });
  });

  describe("moving teams", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.addTeamToUnit(unit.id, form({ teamId: team.id })), "manage_members");
      expect((await teamRow()).unitId).toBeNull();
    });

    it("refuses someone handing a team to a unit's admins with more than they hold; taking it out stays possible", async () => {
      await signInAs(await peopleManager());
      await expectForbidden(await units.addTeamToUnit(unit.id, form({ teamId: team.id })), "manage_members");
      await expectForbidden(await units.setTeamUnit(team.id, form({ unitId: unit.id })), "manage_members");
      expect((await teamRow()).unitId).toBeNull();

      await system().update(s.teams).set({ unitId: unit.id }).where(eq(s.teams.id, team.id));
      expect(await units.setTeamUnit(team.id, form({ unitId: "" }))).toMatchObject({ ok: true });
      expect((await teamRow()).unitId).toBeNull();
    });

    it("moves a team into the unit and back to the organization, auditing each move", async () => {
      await signInAs(acme.admin);
      expect(await units.addTeamToUnit(unit.id, form({ teamId: team.id }))).toMatchObject({ ok: true });
      expect((await teamRow()).unitId).toBe(unit.id);
      expect(await units.setTeamUnit(team.id, form({ unitId: "" }))).toMatchObject({ ok: true });
      expect((await teamRow()).unitId).toBeNull();
      const rows = await auditRows("team.unit_changed");
      expect(rows.map((r) => ({ actor: r.actorId, target: r.targetId, changes: r.changes }))).toEqual([
        { actor: acme.admin.id, target: team.id, changes: [{ field: "Business unit", before: "The organization", after: "Payments" }] },
        { actor: acme.admin.id, target: team.id, changes: [{ field: "Business unit", before: "Payments", after: "The organization" }] },
      ]);
    });
  });

  describe("setUnitAccess", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      expect(await units.setUnitAccess(unit.id, form({ modelsMode: "selected" }))).toMatchObject({ ok: false, forbidden: true });
      expect((await unitRow())!.access).toEqual({});
    });

    it("limits the unit to nothing and audits it", async () => {
      await signInAs(acme.admin);
      expect(await units.setUnitAccess(unit.id, form({ modelsMode: "selected", environmentsMode: "all", toolsMode: "all" }))).toMatchObject({ ok: true });
      expect((await unitRow())!.access).toMatchObject({ models: [], environments: null, tools: null });
      const row = await audited("unit.access_changed", acme.admin);
      expect(row).toMatchObject({ targetType: "unit", targetId: unit.id, changes: [{ field: "Models", before: "Everything", after: "Nothing" }] });
    });
  });

  describe("unit repositories", () => {
    it("refuses a member", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.addUnitRepository(unit.id, form({ pattern: "acme/pay" })), "manage_members");
      expect(await system().select().from(s.repositoryOwners)).toEqual([]);
    });

    it("adds and removes a repository rule, auditing each", async () => {
      await signInAs(acme.admin);
      expect(await units.addUnitRepository(unit.id, form({ pattern: "acme/pay" }))).toMatchObject({ ok: true });
      const [rule] = await system().select().from(s.repositoryOwners).where(eq(s.repositoryOwners.unitId, unit.id));
      expect(rule).toMatchObject({ pattern: "acme/pay" });
      expect(await audited("unit.repository_added", acme.admin)).toMatchObject({ targetId: unit.id, data: { pattern: "acme/pay" } });

      expect(await units.removeUnitRepository(unit.id, rule!.id)).toMatchObject({ ok: true });
      expect(await system().select().from(s.repositoryOwners)).toEqual([]);
      expect(await audited("unit.repository_removed", acme.admin)).toMatchObject({ targetId: unit.id, data: { pattern: "acme/pay" } });
    });

    it("shares only the listed repositories and audits it", async () => {
      await signInAs(acme.admin);
      expect(await units.setUnitRepoSharing(unit.id, form({ reposMode: "selected", repos: "acme/pay\nacme/ledger" }))).toMatchObject({ ok: true });
      expect((await unitRow())!.access.repos).toEqual(["acme/pay", "acme/ledger"]);
      expect(await audited("unit.repo_sharing_changed", acme.admin)).toMatchObject({ changes: [{ field: "Repositories", before: "Everything", after: "acme/pay, acme/ledger" }] });
    });

    it("refuses a member changing repository sharing", async () => {
      await signInAs(acme.member);
      await expectForbidden(await units.setUnitRepoSharing(unit.id, form({ reposMode: "selected", repos: "acme/pay" })), "manage_members");
      expect((await unitRow())!.access.repos).toBeUndefined();
    });
  });

  describe("setTeamCostCentre", () => {
    it("lets the unit's admin set it for a team in their unit, and audits it", async () => {
      await system().update(s.teams).set({ unitId: unit.id }).where(eq(s.teams.id, team.id));
      await system().insert(s.businessUnitAdmins).values({ organizationId: acme.org.id, unitId: unit.id, userId: acme.member.id });
      await signInAs(acme.member);
      expect(await units.setTeamCostCentre(team.id, form({ costCentre: "CC-9" }))).toMatchObject({ ok: true });
      expect((await teamRow()).costCentre).toBe("CC-9");
      expect(await audited("team.cost_centre_changed", acme.member)).toMatchObject({ targetType: "team", targetId: team.id, changes: [{ field: "Cost centre", before: "None", after: "CC-9" }] });
    });

    it("refuses that admin for a team outside their unit", async () => {
      await system().insert(s.businessUnitAdmins).values({ organizationId: acme.org.id, unitId: unit.id, userId: acme.member.id });
      await signInAs(acme.member);
      await expectForbidden(await units.setTeamCostCentre(team.id, form({ costCentre: "CC-9" })), "manage_budgets");
      expect((await teamRow()).costCentre).toBeNull();
    });
  });

  describe("setUnitRetention", () => {
    it("refuses an admin: retention is the owner's", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await units.setUnitRetention(unit.id, form({ sessions: "30" })), "manage_organization");
      expect((await unitRow())!.retention).toBeNull();
    });

    it("sets the unit's periods for the owner and audits them", async () => {
      await signInAs(acme.owner);
      expect(await units.setUnitRetention(unit.id, form({ sessions: "30" }))).toMatchObject({ ok: true });
      expect((await unitRow())!.retention).toEqual({ sessions: 30 });
      const row = await audited("unit.retention_changed", acme.owner);
      expect(row).toMatchObject({ targetType: "unit", targetId: unit.id, data: { retention: { sessions: 30 } } });
      expect(row.changes).toEqual([{ field: expect.any(String), before: "Inherited", after: expect.stringContaining("30") }]);
    });
  });

  it("is signed out without a session", async () => {
    harness.token = undefined;
    await expect(units.createUnit(form({ name: "Lending" }))).rejects.toThrow(/NEXT_REDIRECT \/sign-in/);
  });
});
