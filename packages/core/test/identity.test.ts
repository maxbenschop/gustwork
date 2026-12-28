import { describe, expect, it } from "vitest";
import { canRemoveByHand, defaultRoleFor, groupsFromClaims, planChanges, planGroupSync, previewRules, type GroupRule, type MemberState } from "../src/identity";

const OKTA = "idp-okta";
const rule = (r: Partial<GroupRule> & { group: string }): GroupRule => ({ id: r.group, teamId: null, role: null, unitId: null, lead: false, position: 0, ...r });
const RULES: GroupRule[] = [
  rule({ group: "eng-payments", teamId: "payments" }),
  rule({ group: "payments-leads", teamId: "payments", lead: true }),
  rule({ group: "eng-search", teamId: "search" }),
  rule({ group: "gustwork-admins", role: "admin", position: 0 }),
  rule({ group: "contractors", role: "viewer", position: 1 }),
  rule({ group: "payments-admins", unitId: "unit-payments" }),
  rule({ group: "fintech-admins", unitId: "unit-payments" }),
];
const member = (m: Partial<MemberState> = {}): MemberState => ({ role: "member", roleManagedBy: null, teams: [], units: [], ...m });
const plan = (groups: string[], m: MemberState = member(), rules = RULES) => planGroupSync({ providerId: OKTA, groups, rules, member: m, defaultRole: "member" });

describe("reading groups at sign-in", () => {
  it("Okta: a list of group names, trimmed and deduplicated", () => {
    expect(groupsFromClaims("okta", { groups: ["Eng-Payments", " eng-search ", "eng-search"] })).toEqual({ ok: true, groups: ["Eng-Payments", "eng-search"] });
  });

  it("Okta: no claim means no groups (Okta omits it when the filter matches nothing)", () => {
    expect(groupsFromClaims("okta", {})).toEqual({ ok: true, groups: [] });
  });

  it("a custom claim name, and a single group sent as a string is not split on commas", () => {
    expect(groupsFromClaims("okta", { gustwork_groups: "Payments, EMEA" }, "gustwork_groups")).toEqual({ ok: true, groups: ["Payments, EMEA"] });
  });

  it("Entra ID: group object ids", () => {
    const id = "6f1c2b8e-0d1a-4b4e-9f63-1d2a3b4c5d6e";
    expect(groupsFromClaims("entra", { groups: [id] })).toEqual({ ok: true, groups: [id] });
  });

  it("Entra ID: group overage can't be read, so it isn't treated as 'no change'", () => {
    const overage = groupsFromClaims("entra", { _claim_names: { groups: "src1" }, _claim_sources: { src1: {} } });
    expect(overage.ok).toBe(false);
    expect(groupsFromClaims("entra", { hasgroups: true }).ok).toBe(false);
  });

  it("Google Workspace never sends groups at sign-in", () => {
    expect(groupsFromClaims("google", { groups: ["x@acme.com"] }).ok).toBe(false);
  });

  it("rejects a claim that isn't a list of strings", () => {
    expect(groupsFromClaims("okta", { groups: [{ name: "x" }] }).ok).toBe(false);
  });
});

describe("default role per domain", () => {
  const defaults = [
    { domain: "acme.com", role: "member" },
    { domain: "contractors.acme.com", role: "viewer" },
    { domain: "evil.com", role: "owner" },
  ];
  it("uses the person's email domain", () => {
    expect(defaultRoleFor("ana@Contractors.Acme.com", defaults)).toBe("viewer");
    expect(defaultRoleFor("ana@acme.com", defaults)).toBe("member");
  });
  it("falls back when the domain isn't listed, and never gives Owner", () => {
    expect(defaultRoleFor("ana@other.org", defaults, "viewer")).toBe("viewer");
    expect(defaultRoleFor("x@evil.com", defaults)).toBe("member");
  });
});

describe("planning a sign-in", () => {
  it("joins the mapped teams for the person's groups, as lead when a lead group matches", () => {
    const p = plan(["eng-payments", "payments-leads", "unrelated"]);
    expect(p.join).toEqual([{ teamId: "payments", lead: true }]);
    expect(p.leave).toEqual([]);
    expect(p.changed).toBe(true);
  });

  it("matches group names case-insensitively", () => {
    expect(plan(["ENG-SEARCH"]).join).toEqual([{ teamId: "search", lead: false }]);
  });

  it("removes a person from a mapped team once they leave the group", () => {
    const p = plan([], member({ teams: [{ teamId: "payments", lead: true, managedBy: OKTA }] }));
    expect(p.leave).toEqual(["payments"]);
  });

  it("takes over hand-made memberships of a mapped team", () => {
    const manual = member({ teams: [{ teamId: "payments", lead: false, managedBy: null }] });
    expect(plan(["eng-payments"], manual).update).toEqual([{ teamId: "payments", lead: false }]);
    expect(plan([], manual).leave).toEqual(["payments"]);
  });

  it("keeps hand-made memberships of unmapped teams", () => {
    const p = plan([], member({ teams: [{ teamId: "design", lead: true, managedBy: null }] }));
    expect(p.leave).toEqual([]);
    expect(p.changed).toBe(false);
  });

  it("removes a membership the provider made once its rule is gone", () => {
    const p = plan(["eng-design"], member({ teams: [{ teamId: "design", lead: false, managedBy: OKTA }] }));
    expect(p.leave).toEqual(["design"]);
  });

  it("leaves memberships another provider manages in teams this one doesn't map", () => {
    const p = plan([], member({ teams: [{ teamId: "design", lead: false, managedBy: "idp-entra" }] }));
    expect(p.leave).toEqual([]);
  });

  it("leaves memberships another provider manages, even in a team this one maps", () => {
    const entra = member({ teams: [{ teamId: "payments", lead: false, managedBy: "idp-entra" }] });
    expect(plan([], entra)).toMatchObject({ leave: [], changed: false });
    expect(plan(["eng-payments"], entra)).toMatchObject({ join: [], update: [], changed: false });
  });

  it("changes nothing when everything already matches", () => {
    const m = member({ role: "admin", roleManagedBy: OKTA, teams: [{ teamId: "search", lead: false, managedBy: OKTA }] });
    expect(plan(["eng-search", "gustwork-admins"], m).changed).toBe(false);
  });

  it("sets the role from the first matching role rule", () => {
    const p = plan(["contractors", "gustwork-admins"]);
    expect(p).toMatchObject({ role: "admin", roleManagedBy: OKTA });
  });

  it("returns a provider-set role to the domain default when no role group matches any more", () => {
    const p = planGroupSync({ providerId: OKTA, groups: [], rules: RULES, member: member({ role: "admin", roleManagedBy: OKTA }), defaultRole: "viewer" });
    expect(p).toMatchObject({ role: "viewer", roleManagedBy: null, changed: true });
  });

  it("leaves a hand-set role alone when no role group matches", () => {
    expect(plan([], member({ role: "admin" }))).toMatchObject({ role: "admin", roleManagedBy: null, changed: false });
  });

  it("never changes an owner's role", () => {
    expect(plan(["contractors"], member({ role: "owner" }))).toMatchObject({ role: "owner", changed: false });
  });

  it("never grants Owner, even if a rule says so", () => {
    const rules = [rule({ group: "root", role: "owner" })];
    expect(plan(["root"], member(), rules).role).toBe("member");
  });

  it("removes everything mapped when groups can't be read (fail closed)", () => {
    const groups = groupsFromClaims("entra", { hasgroups: true }).groups;
    const m = member({ role: "admin", roleManagedBy: OKTA, teams: [{ teamId: "payments", lead: false, managedBy: OKTA }] });
    expect(plan(groups, m)).toMatchObject({ leave: ["payments"], role: "member", roleManagedBy: null });
  });

  it("describes each change for the audit log", () => {
    const m = member({ teams: [{ teamId: "search", lead: false, managedBy: OKTA }] });
    const p = plan(["eng-payments", "gustwork-admins"], m);
    expect(planChanges(p, m)).toEqual([
      { action: "team.join", teamId: "payments", lead: false },
      { action: "team.leave", teamId: "search" },
      { action: "role.change", from: "member", to: "admin" },
    ]);
  });
});

describe("business unit admins from groups", () => {
  it("makes someone in a mapped group an admin of the unit, managed by the provider", () => {
    const m = member();
    const p = plan(["Payments-Admins"], m);
    expect(p).toMatchObject({ adminOf: ["unit-payments"], adminManaged: [], adminRemoved: [], changed: true });
    expect(planChanges(p, m)).toEqual([{ action: "unit.admin_added", unitId: "unit-payments" }]);
  });

  it("several groups may map to one unit: being in any of them keeps the flag", () => {
    const m = member({ units: [{ unitId: "unit-payments", managedBy: OKTA }] });
    expect(plan(["fintech-admins"], m)).toMatchObject({ adminOf: [], adminRemoved: [], changed: false });
  });

  it("removes the flag when they leave the group", () => {
    const m = member({ units: [{ unitId: "unit-payments", managedBy: OKTA }] });
    const p = plan([], m);
    expect(p).toMatchObject({ adminRemoved: ["unit-payments"], changed: true });
    expect(planChanges(p, m)).toEqual([{ action: "unit.admin_removed", unitId: "unit-payments" }]);
  });

  it("takes over a hand-set flag when they are in the group, and removes it in a mapped unit when they aren't", () => {
    const m = member({ units: [{ unitId: "unit-payments", managedBy: null }] });
    expect(plan(["payments-admins"], m)).toMatchObject({ adminOf: [], adminManaged: ["unit-payments"] });
    expect(plan([], m)).toMatchObject({ adminRemoved: ["unit-payments"] });
  });

  it("leaves admin flags of unmapped units alone", () => {
    expect(plan([], member({ units: [{ unitId: "unit-search", managedBy: null }] })).changed).toBe(false);
  });

  it("removes a flag the provider set once its rule is gone", () => {
    expect(plan([], member({ units: [{ unitId: "unit-search", managedBy: OKTA }] }))).toMatchObject({ adminRemoved: ["unit-search"] });
  });

  it("leaves a flag another provider set to that provider", () => {
    const m = member({ units: [{ unitId: "unit-payments", managedBy: "idp-entra" }] });
    expect(plan([], m).changed).toBe(false);
    expect(plan(["payments-admins"], m).changed).toBe(false);
  });

  it("removes mapped unit admin flags on group overage (fail closed)", () => {
    const overage = groupsFromClaims("entra", { _claim_names: { groups: "src1" }, _claim_sources: { src1: {} } });
    expect(overage.ok).toBe(false);
    const m = member({ units: [{ unitId: "unit-payments", managedBy: OKTA }, { unitId: "unit-search", managedBy: null }] });
    expect(plan(overage.groups, m)).toMatchObject({ adminOf: [], adminRemoved: ["unit-payments"] });
  });
});

describe("previewing rules before saving", () => {
  it("lists who would join and leave each team, and whose role changes", () => {
    const people = [
      { name: "Sam", email: "sam@acme.com", groups: ["eng-payments"], member: member() },
      { name: "Ana", email: "ana@acme.com", groups: ["eng-payments", "gustwork-admins"], member: member() },
      { name: "Kim", email: "kim@acme.com", groups: [], member: member({ teams: [{ teamId: "payments", lead: false, managedBy: OKTA }] }) },
    ];
    const preview = previewRules({ providerId: OKTA, rules: RULES, people, defaults: [] });
    expect(preview.teams).toEqual([{ teamId: "payments", join: ["Ana", "Sam"], leave: ["Kim"] }]);
    expect(preview.roles).toEqual([{ name: "Ana", from: "member", to: "admin" }]);
    expect(preview.units).toEqual([]);
  });

  it("lists who would become or stop being admins of each unit", () => {
    const people = [
      { name: "Sam", email: "sam@acme.com", groups: ["payments-admins"], member: member() },
      { name: "Ana", email: "ana@acme.com", groups: ["fintech-admins"], member: member() },
      { name: "Kim", email: "kim@acme.com", groups: [], member: member({ units: [{ unitId: "unit-payments", managedBy: null }] }) },
    ];
    expect(previewRules({ providerId: OKTA, rules: RULES, people, defaults: [] }).units).toEqual([{ unitId: "unit-payments", add: ["Ana", "Sam"], remove: ["Kim"] }]);
  });
});

describe("hand edits to a mapped team", () => {
  it("allows removing memberships no mapping provider manages", () => {
    expect(canRemoveByHand({ managedBy: null }, [OKTA])).toBe(true);
    expect(canRemoveByHand({ managedBy: "idp-entra" }, [OKTA])).toBe(true);
  });

  it("refuses removing a membership the team's mapping provider manages", () => {
    expect(canRemoveByHand({ managedBy: OKTA }, [OKTA])).toBe(false);
  });
});
