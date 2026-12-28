import { describe, expect, it } from "vitest";
import {
  BUILTIN_ROLES,
  PERMISSIONS,
  can,
  check,
  checkAssignRole,
  checkCancelRun,
  checkTakeOverRun,
  checkChangeMember,
  checkGrantPermissions,
  dependenciesOf,
  dependentsOf,
  describeChanges,
  normalizePermissions,
  resolveRole,
  type Actor,
  type AnyPermission,
  type CustomRole,
} from "../src/index";

const actor = (role: string, extra: Partial<Actor> = {}, custom: CustomRole[] = []): Actor => ({
  id: `u-${role}`,
  name: role,
  role: resolveRole(role, custom),
  teams: [],
  leads: [],
  ...extra,
});

/** The documented matrix in docs/permissions.md. Keep both in sync. */
const MATRIX: Record<AnyPermission, [owner: boolean, admin: boolean, member: boolean, viewer: boolean]> = {
  view_workspaces: [true, true, true, true],
  comment: [true, true, true, true],
  start_sessions: [true, true, true, false],
  write_plans: [true, true, true, false],
  approve_plans: [true, true, true, false],
  hand_off: [true, true, true, false],
  hand_off_without_approval: [true, true, false, false],
  hand_off_over_review_cap: [true, true, false, false],
  cancel_runs: [true, true, true, false],
  cancel_any_run: [true, true, false, false],
  take_over_runs: [true, true, true, false],
  take_over_any_run: [true, true, false, false],
  review_pull_requests: [true, true, true, false],
  manage_workspaces: [true, true, false, false],
  manage_models: [true, true, false, false],
  manage_environments: [true, true, false, false],
  manage_tools: [true, true, false, false],
  manage_blueprints: [true, true, false, false],
  manage_reviewers: [true, true, false, false],
  manage_members: [true, true, false, false],
  manage_budgets: [true, true, false, false],
  view_audit_log: [true, true, false, false],
  view_usage: [true, true, true, false],
  view_system: [true, true, false, false],
  manage_sign_in: [true, false, false, false],
  manage_github: [true, false, false, false],
  transfer_ownership: [true, false, false, false],
  manage_organization: [true, false, false, false],
};

describe("built-in roles", () => {
  it("covers every permission in the matrix", () => {
    for (const p of PERMISSIONS) expect(MATRIX).toHaveProperty(p.id);
  });

  for (const [perm, row] of Object.entries(MATRIX)) {
    it(`matches the matrix for ${perm}`, () => {
      BUILTIN_ROLES.forEach((role, i) => expect(can(actor(role), perm as AnyPermission), `${role} ${perm}`).toBe(row[i]));
    });
  }

  it("built-in roles are internally consistent: every dependency is held", () => {
    for (const role of BUILTIN_ROLES) {
      const perms = [...resolveRole(role).permissions].filter((p) => PERMISSIONS.some((x) => x.id === p));
      expect(normalizePermissions(perms).sort()).toEqual([...perms].sort());
    }
  });

  it("explains a denial in plain words", () => {
    expect(check(actor("viewer"), "start_sessions")).toEqual({ allowed: false, reason: "Viewers can't start sessions." });
    expect(check(actor("member"), "hand_off")).toEqual({ allowed: true, reason: "Role: Member" });
    expect(check(actor("admin"), "manage_sign_in").reason).toBe("Admins can't manage sign-in.");
  });
});

describe("custom roles", () => {
  const releaseManager: CustomRole = { id: "r1", name: "Release manager", description: "", basedOn: "viewer", permissions: ["hand_off"] };

  it("adds dependencies automatically", () => {
    expect(normalizePermissions(["hand_off"])).toEqual(["view_workspaces", "start_sessions", "hand_off"]);
    expect(dependenciesOf("write_plans")).toEqual(["view_workspaces", "start_sessions"]);
    expect(dependentsOf("start_sessions")).toEqual(["write_plans", "hand_off", "hand_off_without_approval", "hand_off_over_review_cap", "review_pull_requests"]);
  });

  it("never grants owner-only or unknown permissions", () => {
    expect(normalizePermissions(["transfer_ownership", "manage_sign_in", "nope", "comment"])).toEqual(["view_workspaces", "comment"]);
  });

  it("resolves to its permissions and names itself in denials", () => {
    const a = actor("r1", {}, [releaseManager]);
    expect(can(a, "hand_off")).toBe(true);
    expect(can(a, "start_sessions")).toBe(true);
    expect(can(a, "comment")).toBe(false);
    expect(check(a, "manage_models").reason).toBe("People with the Release manager role can't manage models.");
  });

  it("a deleted custom role grants nothing", () => {
    expect(resolveRole("gone").permissions.size).toBe(0);
  });

  it("summarises changes from the base role", () => {
    expect(describeChanges("member", [...resolveRole("member").permissions, "manage_tools"].filter((p) => p !== "approve_plans"))).toEqual({
      added: ["manage_tools"],
      removed: ["approve_plans"],
    });
  });
});

describe("cancel runs", () => {
  const run = (createdBy: string | null, creatorTeams: string[] = []) => ({ createdBy, creatorTeams });

  it("admins cancel any run", () => expect(checkCancelRun(actor("admin"), run("someone")).allowed).toBe(true));
  it("members cancel their own runs", () => expect(checkCancelRun(actor("member"), run("u-member")).allowed).toBe(true));
  it("members can't cancel others' runs", () => expect(checkCancelRun(actor("member"), run("someone", ["t1"])).allowed).toBe(false));
  it("leads cancel their team's runs", () => expect(checkCancelRun(actor("member", { teams: ["t1"], leads: ["t1"] }), run("someone", ["t1"])).allowed).toBe(true));
  it("plain team members can't", () => expect(checkCancelRun(actor("member", { teams: ["t1"] }), run("someone", ["t1"])).allowed).toBe(false));
  it("viewers can't cancel even their own", () => expect(checkCancelRun(actor("viewer"), run("u-viewer")).allowed).toBe(false));
  it("unowned runs need cancel_any_run", () => expect(checkCancelRun(actor("member"), run(null)).allowed).toBe(false));
});

describe("taking over runs", () => {
  const run = (createdBy: string | null, creatorTeams: string[] = []) => ({ createdBy, creatorTeams });
  it("admins take over any run", () => expect(checkTakeOverRun(actor("admin"), run("someone")).allowed).toBe(true));
  it("members take over their own runs", () => expect(checkTakeOverRun(actor("member"), run("u-member")).allowed).toBe(true));
  it("members can't take over others' runs", () => {
    expect(checkTakeOverRun(actor("member"), run("someone", ["t1"]))).toEqual({ allowed: false, reason: "You can only take over runs you started, or your team's runs if you lead the team." });
  });
  it("leads take over their team's runs", () => expect(checkTakeOverRun(actor("member", { teams: ["t1"], leads: ["t1"] }), run("someone", ["t1"])).allowed).toBe(true));
  it("viewers can't, even their own", () => expect(checkTakeOverRun(actor("viewer"), run("u-viewer")).reason).toBe("Viewers can't take over runs."));
  it("is separate from cancelling", () => {
    const role: CustomRole = { id: "r", name: "Canceller", description: "", basedOn: "viewer", permissions: ["cancel_runs"] };
    expect(checkTakeOverRun(actor("r", { id: "me" }, [role]), run("me")).allowed).toBe(false);
  });
});

describe("assigning roles", () => {
  it("only owners make owners", () => {
    expect(checkAssignRole(actor("admin"), resolveRole("owner")).reason).toBe("Only an owner can make someone an owner.");
    expect(checkAssignRole(actor("owner"), resolveRole("owner")).allowed).toBe(true);
    expect(checkAssignRole(actor("admin"), resolveRole("admin")).allowed).toBe(true);
  });

  it("members and viewers can't assign roles", () => {
    expect(checkAssignRole(actor("member"), resolveRole("viewer")).allowed).toBe(false);
    expect(checkAssignRole(actor("viewer"), resolveRole("viewer")).allowed).toBe(false);
  });

  it("you can't grant permissions you don't hold", () => {
    const delegate: CustomRole = { id: "d", name: "People manager", description: "", basedOn: "viewer", permissions: ["manage_members"] };
    const a = actor("d", {}, [delegate]);
    expect(checkGrantPermissions(a, ["manage_members"]).allowed).toBe(true);
    expect(checkGrantPermissions(a, ["hand_off"]).reason).toBe("You can't grant permissions you don't hold: View workspaces, Start sessions, Hand off to agents.");
    expect(checkAssignRole(a, resolveRole("member")).allowed).toBe(false);
  });

  it("protects owners and the last owner", () => {
    expect(checkChangeMember(actor("admin"), { id: "o", role: "owner" }, "member", 2).reason).toBe("Only an owner can change or remove an owner.");
    expect(checkChangeMember(actor("owner"), { id: "o", role: "owner" }, "admin", 1).allowed).toBe(false);
    expect(checkChangeMember(actor("owner"), { id: "o", role: "owner" }, null, 1).allowed).toBe(false);
    expect(checkChangeMember(actor("owner"), { id: "o", role: "owner" }, "admin", 2).allowed).toBe(true);
    expect(checkChangeMember(actor("admin"), { id: "m", role: "member" }, "viewer", 1).allowed).toBe(true);
  });
});
