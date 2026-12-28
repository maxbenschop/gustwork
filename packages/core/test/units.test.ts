/**
 * The permission test suite for business units, part 1 (docs/business-units.md): a unit admin
 * can't change anything outside their unit. Part 2 calls every server action as a unit admin
 * (apps/web/app/actions.test.ts); part 3 checks what they see (apps/web/lib/units.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
  OWNER_ONLY,
  PERMISSIONS,
  UNIT_ADMIN_PERMISSIONS,
  canAnywhere,
  canIn,
  canUse,
  checkCanInvite,
  checkIn,
  checkInvite,
  checkUnitRoleChange,
  checkWorkspaceAccess,
  unitRoleKeys,
  costCentreFor,
  parseCostCentre,
  resolveRole,
  unitsFor,
  usable,
  accessSummary,
  type Actor,
  type AnyPermission,
  type TeamAccess,
} from "../src/index";

const PAYMENTS = "u-payments";
const RISK = "u-risk";
const EVERY: AnyPermission[] = [...PERMISSIONS.map((p) => p.id), ...OWNER_ONLY];

const actor = (role: string, extra: Partial<Actor> = {}): Actor => ({ id: `p-${role}`, name: role, role: resolveRole(role), teams: [], leads: [], ...extra });
/** Administers Payments (teams t-cards and t-ledger), with the given organization role. */
const paymentsAdmin = (role: string) => actor(role, { adminOf: [PAYMENTS], adminTeams: ["t-cards", "t-ledger"] });

describe("a business unit admin", () => {
  for (const role of ["viewer", "member"]) {
    describe(`whose role is ${role}`, () => {
      const a = paymentsAdmin(role);
      const own = resolveRole(role).permissions;

      for (const p of EVERY) {
        it(`${p}: nothing extra in another unit, by unit or by team`, () => {
          expect(canIn(a, p, { unitId: RISK })).toBe(own.has(p));
          expect(canIn(a, p, { teamId: "t-fraud" })).toBe(own.has(p));
        });

        it(`${p}: nothing extra on what the organization owns`, () => {
          expect(canIn(a, p, {})).toBe(own.has(p));
          expect(canIn(a, p, { unitId: null, teamId: null })).toBe(own.has(p));
        });

        it(`${p}: in their unit, the role plus the unit admin permissions`, () => {
          const expected = own.has(p) || (UNIT_ADMIN_PERMISSIONS as readonly string[]).includes(p);
          expect(canIn(a, p, { unitId: PAYMENTS })).toBe(expected);
          expect(canIn(a, p, { teamId: "t-cards" })).toBe(expected);
        });
      }

      it("is told why something outside the unit is refused", () => {
        expect(checkIn(a, "manage_models", { unitId: RISK }).reason).toMatch(/another business unit/);
      });

      it("lists only their unit for what the role doesn't give", () => {
        expect(unitsFor(a, "manage_models")).toEqual([PAYMENTS]);
        expect(unitsFor(a, "view_audit_log")).toEqual([]);
      });
    });
  }

  it("never gets roles' org-wide powers from administering a unit", () => {
    const a = paymentsAdmin("member");
    for (const p of ["manage_blueprints", "view_audit_log", "cancel_any_run", "take_over_any_run", "hand_off_without_approval", ...OWNER_ONLY] as const) {
      expect(canIn(a, p, { unitId: PAYMENTS }), p).toBe(false);
      expect(canAnywhere(a, p), p).toBe(false);
    }
  });

  it("manages only their own unit's reviewers", () => {
    const a = paymentsAdmin("member");
    expect(canIn(a, "manage_reviewers", { unitId: PAYMENTS })).toBe(true);
    expect(canIn(a, "manage_reviewers", { unitId: RISK })).toBe(false);
    expect(canIn(a, "manage_reviewers", {})).toBe(false);
  });

  it("passes the quick check only for what a unit admin can do somewhere", () => {
    expect(canAnywhere(paymentsAdmin("member"), "manage_workspaces")).toBe(true);
    expect(canAnywhere(actor("member"), "manage_workspaces")).toBe(false);
    expect(canAnywhere(actor("member", { adminOf: [] }), "manage_workspaces")).toBe(false);
  });

  it("sees the workspaces of their unit's teams and no other", () => {
    const a = paymentsAdmin("member");
    expect(checkWorkspaceAccess(a, { teamId: "t-cards" }).allowed).toBe(true);
    expect(checkWorkspaceAccess(a, { teamId: "t-fraud" }).allowed).toBe(false);
    expect(checkWorkspaceAccess(a, { teamId: null }).allowed).toBe(false);
  });

  it("leaves owners and admins managing every unit", () => {
    for (const role of ["owner", "admin"]) {
      expect(canIn(actor(role), "manage_models", { unitId: RISK })).toBe(true);
      expect(unitsFor(actor(role), "manage_models")).toBeNull();
    }
  });
});

describe("what a unit's teams may use", () => {
  // Payments may use the organization's Anthropic provider but not its OpenAI one, and owns a provider of its own.
  const cards: TeamAccess = { id: "t-cards", name: "Cards", access: {}, unitId: PAYMENTS, unitAccess: { models: ["anthropic"] } };
  const ledger: TeamAccess = { id: "t-ledger", name: "Ledger", access: { models: ["anthropic", "openai", "payments-own"] }, unitId: PAYMENTS, unitAccess: { models: ["anthropic"] } };
  const fraud: TeamAccess = { id: "t-fraud", name: "Fraud", access: {}, unitId: RISK, unitAccess: {} };
  const platform: TeamAccess = { id: "t-platform", name: "Platform", access: {} };
  const teams = [cards, fraud, ledger, platform];
  const org = (id: string) => ({ id, unitId: null });
  const own = { id: "payments-own", unitId: PAYMENTS };

  it("keeps a unit's own provider inside the unit", () => {
    expect(canUse(teams, ["t-cards"], "models", own)).toBe(true);
    expect(canUse(teams, ["t-fraud"], "models", own)).toBe(false);
    expect(canUse(teams, ["t-platform"], "models", own)).toBe(false);
    // Someone in no team, and a workspace without one, never reach it.
    expect(canUse(teams, [], "models", own)).toBe(false);
    expect(canUse([], [], "models", own)).toBe(false);
  });

  it("limits the organization's things to what is shared with the unit, whatever the team's list says", () => {
    expect(canUse(teams, ["t-cards"], "models", org("anthropic"))).toBe(true);
    expect(canUse(teams, ["t-cards"], "models", org("openai"))).toBe(false);
    expect(canUse(teams, ["t-ledger"], "models", org("openai"))).toBe(false);
    expect(canUse(teams, ["t-fraud"], "models", org("openai"))).toBe(true);
    expect(canUse(teams, ["t-platform"], "models", org("openai"))).toBe(true);
  });

  it("filters pickers and names who can use a unit's own things", () => {
    expect(usable([org("anthropic"), org("openai"), own], teams, ["t-ledger"], "models").map((p) => p.id)).toEqual(["anthropic", "payments-own"]);
    expect(accessSummary(teams, "models", own)).toEqual({ everyone: false, teams: ["Cards", "Ledger"] });
  });
});

describe("cost centres", () => {
  it("uses the team's, else the unit's", () => {
    expect(costCentreFor({ costCentre: "CC-200" }, { costCentre: "CC-100" })).toBe("CC-200");
    expect(costCentreFor({ costCentre: null }, { costCentre: "CC-100" })).toBe("CC-100");
    expect(costCentreFor({ costCentre: "  " }, null)).toBeNull();
    expect(costCentreFor(null, null)).toBeNull();
  });

  it("trims what was typed and refuses very long values", () => {
    expect(parseCostCentre("  CC-100 ")).toBe("CC-100");
    expect(parseCostCentre("")).toBeNull();
    expect(() => parseCostCentre("x".repeat(81))).toThrow(/80/);
  });
});

/* gustwork#222: inviting into a unit and setting roles inside the organization's list. */
describe("people in a business unit", () => {
  const pat: Actor = { id: "pat", name: "Pat", role: resolveRole("member"), teams: [], leads: [], adminOf: [PAYMENTS], adminTeams: ["checkout", "ledger"] };
  const rules = (roles = unitRoleKeys({})) => ({ roles, teamsInUnits: new Set(["checkout", "ledger", "fraud"]) });
  const ana = { id: "ana", name: "Ana", role: resolveRole("member"), teams: [{ id: "checkout", name: "Checkout" }] };

  it("lets units give Member and Viewer by default, and never Admin or Owner", () => {
    expect(unitRoleKeys({})).toEqual(["member", "viewer"]);
    expect(unitRoleKeys({ unitRoles: ["admin", "owner", "viewer"] })).toEqual(["viewer"]);
    expect(unitRoleKeys({ unitRoles: [] })).toEqual([]);
  });

  it("invites into the unit's teams only, with a role on the list", () => {
    expect(checkCanInvite(pat).allowed).toBe(true);
    expect(checkCanInvite({ ...pat, adminTeams: [] }).allowed).toBe(false);
    expect(checkInvite(pat, resolveRole("member"), ["checkout", "ledger"], rules()).allowed).toBe(true);
    expect(checkInvite(pat, resolveRole("member"), ["checkout", "fraud"], rules()).allowed).toBe(false);
    expect(checkInvite(pat, resolveRole("member"), [], rules()).allowed).toBe(false);
    expect(checkInvite(pat, resolveRole("admin"), ["checkout"], rules()).allowed).toBe(false);
    expect(checkInvite(pat, resolveRole("member"), ["checkout"], rules(["viewer"])).allowed).toBe(false);
  });

  it("holds a lead of a unit's team to the unit's list, and leaves other leads alone", () => {
    const lead: Actor = { id: "lee", name: "Lee", role: resolveRole("member"), teams: ["checkout", "web"], leads: ["checkout", "web"] };
    expect(checkInvite(lead, resolveRole("member"), ["checkout"], rules(["viewer"])).allowed).toBe(false);
    expect(checkInvite(lead, resolveRole("viewer"), ["checkout"], rules(["viewer"])).allowed).toBe(true);
    expect(checkInvite(lead, resolveRole("member"), ["web"], rules(["viewer"])).allowed).toBe(true);
  });

  it("changes roles only for people whose teams are all in the unit, inside the list and their own role", () => {
    expect(checkUnitRoleChange(pat, ana, resolveRole("viewer"), rules()).allowed).toBe(true);
    expect(checkUnitRoleChange(pat, { ...ana, teams: [...ana.teams, { id: "web", name: "Web" }] }, resolveRole("viewer"), rules()).reason).toBe("Ana is also in Web, outside your business unit. An organization admin can change their role.");
    expect(checkUnitRoleChange(pat, { ...ana, teams: [] }, resolveRole("viewer"), rules()).allowed).toBe(false);
    expect(checkUnitRoleChange(pat, { ...ana, id: "pat" }, resolveRole("viewer"), rules()).allowed).toBe(false);
    expect(checkUnitRoleChange(pat, ana, resolveRole("admin"), rules()).allowed).toBe(false);
    expect(checkUnitRoleChange(pat, { ...ana, role: resolveRole("admin") }, resolveRole("viewer"), rules()).allowed).toBe(false);
    expect(checkUnitRoleChange({ ...pat, role: resolveRole("viewer") }, { ...ana, role: resolveRole("viewer") }, resolveRole("member"), rules()).reason).toMatch(/can't grant permissions you don't hold/);
    expect(checkUnitRoleChange({ ...pat, adminOf: [], adminTeams: [] }, ana, resolveRole("viewer"), rules()).allowed).toBe(false);
  });
});
