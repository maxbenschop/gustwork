/**
 * Identity provider groups → teams, roles and business unit admins. Pure functions only: the web app
 * reads a person's groups at sign-in, asks `planGroupSync` what should change,
 * and writes the result (docs/sign-in.md).
 *
 * The rules:
 * - A team with at least one mapping rule is *mapped*: its membership follows
 *   the identity provider. People in a matching group join; everyone else
 *   leaves at their next sign-in. Unmapped teams stay manual.
 * - Role rules are ordered; the first one whose group matches sets the role.
 *   When none matches, a role the provider set falls back to the default role
 *   for the person's email domain. A role set by hand is left alone.
 * - A business unit with at least one mapping rule is mapped the same way: people in a
 *   matching group become its admins, and everyone else's admin flag goes at their next
 *   sign-in (gustwork#219). Unmapped units stay manual.
 * - Owners are never changed by a mapping, and no rule can grant Owner.
 * - When groups can't be read (e.g. Entra ID group overage), the person is
 *   treated as in no groups: access is removed, never kept by accident.
 */

/** Where a provider's groups come from: its token's claims (Okta, Entra ID), Google's Directory API, or SCIM provisioning. */
export const IDP_KINDS = ["okta", "entra", "google", "scim"] as const;
export type IdpKind = (typeof IDP_KINDS)[number];
export const isIdpKind = (k: string): k is IdpKind => (IDP_KINDS as readonly string[]).includes(k);
export const IDP_LABELS: Record<IdpKind, string> = { okta: "Okta", entra: "Entra ID", google: "Google Workspace", scim: "SCIM provisioning" };

/** One mapping rule: a group to a team (optionally as lead), to a role, or to the admins of a business unit. */
export interface GroupRule {
  id: string;
  /** Group name (Okta), object id (Entra ID) or group email (Google Workspace). Compared case-insensitively. */
  group: string;
  teamId: string | null;
  role: string | null;
  /** A business unit whose admins the group's members become. */
  unitId: string | null;
  lead: boolean;
  /** Order among role rules: lower wins. */
  position: number;
}

export interface DomainRole {
  domain: string;
  role: string;
}

export type GroupsResult = { ok: true; groups: string[] } | { ok: false; groups: []; reason: string };

const normalize = (groups: readonly string[]) => [...new Set(groups.map((g) => g.trim()).filter(Boolean))];
const unreadable = (reason: string): GroupsResult => ({ ok: false, groups: [], reason });

/**
 * Reads the groups claim from ID token or userinfo claims.
 * - Okta omits the claim when no group matches its filter, so a missing claim means no groups.
 * - Entra ID replaces the claim with `_claim_names.groups` (or `hasgroups`) when someone is in
 *   too many groups ("overage"). We can't tell which groups then, so it reads as unreadable.
 * - Google Workspace never sends groups; use a `GroupDirectory` instead.
 */
export function groupsFromClaims(kind: IdpKind, claims: Record<string, unknown>, claim = "groups"): GroupsResult {
  if (kind === "google") return unreadable("Google Workspace doesn't send groups at sign-in; they come from the Directory API.");
  if (kind === "scim") return unreadable("This provider's groups come from SCIM provisioning, not from sign-in.");
  const names = claims._claim_names as Record<string, unknown> | undefined;
  if (kind === "entra" && (claims.hasgroups === true || claims.hasgroups === "true" || (names && claim in names))) {
    return unreadable("Entra ID left out the groups because this person is in too many. Assign groups to the app and emit only those.");
  }
  const value = claims[claim];
  if (value === undefined || value === null) return { ok: true, groups: [] };
  // A single group may arrive as a plain string. Group names can contain commas, so never split it.
  if (typeof value === "string") return { ok: true, groups: normalize([value]) };
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return { ok: true, groups: normalize(value) };
  return unreadable(`The "${claim}" claim isn't a list of group names.`);
}

export const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();

/** The role a new person from this email domain starts with. Never Owner. */
export function defaultRoleFor(email: string, defaults: readonly DomainRole[], fallback = "member"): string {
  const d = domainOf(email);
  const hit = defaults.find((x) => x.domain.trim().toLowerCase() === d);
  return hit && hit.role !== "owner" ? hit.role : fallback;
}

export interface Membership {
  teamId: string;
  lead: boolean;
  /** The identity provider that manages this membership, or null when it was added by hand. */
  managedBy: string | null;
}

/** A business unit admin flag. */
export interface UnitAdmin {
  unitId: string;
  /** The identity provider that set this flag, or null when it was set by hand. */
  managedBy: string | null;
}

/** A person as far as group mapping is concerned. */
export interface MemberState {
  role: string;
  roleManagedBy: string | null;
  teams: readonly Membership[];
  /** The business units they are an admin of. */
  units: readonly UnitAdmin[];
}

export interface SyncPlan {
  role: string;
  roleManagedBy: string | null;
  /** New memberships, all managed by the provider. */
  join: { teamId: string; lead: boolean }[];
  /** Existing memberships that become managed by the provider, or whose lead flag changes. */
  update: { teamId: string; lead: boolean }[];
  leave: string[];
  /** Units they become an admin of, managed by the provider. */
  adminOf: string[];
  /** Admin flags set by hand that the provider now manages. */
  adminManaged: string[];
  /** Units they stop being an admin of. */
  adminRemoved: string[];
  changed: boolean;
}

/**
 * Whether an admin may remove this membership by hand. In a mapped team, only memberships a
 * mapping provider manages are locked: anything else (added by hand, or by a provider that no
 * longer maps the team) would otherwise stay until that person signs in with the provider, which
 * may be never.
 */
export const canRemoveByHand = (membership: Pick<Membership, "managedBy">, mappingProviders: readonly string[]) =>
  membership.managedBy === null || !mappingProviders.includes(membership.managedBy);

export const isMappedTeam = (rules: readonly GroupRule[], teamId: string) => rules.some((r) => r.teamId === teamId);
export const isMappedUnit = (rules: readonly GroupRule[], unitId: string) => rules.some((r) => r.unitId === unitId);

/** What a sign-in with these groups changes for this person, under one provider's rules. */
export function planGroupSync(input: { providerId: string; groups: readonly string[]; rules: readonly GroupRule[]; member: MemberState; defaultRole: string }): SyncPlan {
  const { providerId, rules, member } = input;
  const groups = new Set(input.groups.map((g) => g.trim().toLowerCase()));
  const matching = rules.filter((r) => groups.has(r.group.trim().toLowerCase()));

  const desired = new Map<string, boolean>();
  for (const r of matching) if (r.teamId) desired.set(r.teamId, (desired.get(r.teamId) ?? false) || r.lead);
  const mapped = new Set(rules.flatMap((r) => (r.teamId ? [r.teamId] : [])));
  const current = new Map(member.teams.map((m) => [m.teamId, m]));

  const join: SyncPlan["join"] = [];
  const update: SyncPlan["update"] = [];
  const leave: string[] = [];
  // A membership another provider manages is that provider's to change, so two providers that
  // map the same team never undo each other. (Admins can't map one team from two providers.)
  const othersOwn = (m: Membership) => m.managedBy !== null && m.managedBy !== providerId;
  for (const [teamId, lead] of desired) {
    const cur = current.get(teamId);
    if (cur && othersOwn(cur)) continue;
    if (!cur) join.push({ teamId, lead });
    else if (cur.lead !== lead || cur.managedBy !== providerId) update.push({ teamId, lead });
  }
  for (const m of member.teams) {
    if (desired.has(m.teamId) || othersOwn(m)) continue;
    // In a mapped team without a matching group, or kept by a rule that no longer exists.
    if (mapped.has(m.teamId) || m.managedBy === providerId) leave.push(m.teamId);
  }

  // Business unit admins: the same rules as team membership, without a lead flag.
  const wantUnits = new Set(matching.flatMap((r) => (r.unitId ? [r.unitId] : [])));
  const mappedUnits = new Set(rules.flatMap((r) => (r.unitId ? [r.unitId] : [])));
  const currentUnits = new Map(member.units.map((u) => [u.unitId, u]));
  const adminOf: string[] = [];
  const adminManaged: string[] = [];
  const adminRemoved: string[] = [];
  for (const unitId of wantUnits) {
    const cur = currentUnits.get(unitId);
    // A flag another provider set is that provider's to change, as with teams.
    if (cur && cur.managedBy !== null && cur.managedBy !== providerId) continue;
    if (!cur) adminOf.push(unitId);
    else if (cur.managedBy !== providerId) adminManaged.push(unitId);
  }
  for (const u of member.units) {
    if (wantUnits.has(u.unitId) || (u.managedBy !== null && u.managedBy !== providerId)) continue;
    if (mappedUnits.has(u.unitId) || u.managedBy === providerId) adminRemoved.push(u.unitId);
  }

  let role = member.role;
  let roleManagedBy = member.roleManagedBy;
  if (member.role !== "owner") {
    const rule = matching.filter((r) => r.role && r.role !== "owner").sort((a, b) => a.position - b.position)[0];
    if (rule) {
      role = rule.role!;
      roleManagedBy = providerId;
    } else if (member.roleManagedBy === providerId) {
      role = input.defaultRole === "owner" ? "member" : input.defaultRole;
      roleManagedBy = null;
    }
  }

  const changed =
    join.length > 0 ||
    update.length > 0 ||
    leave.length > 0 ||
    adminOf.length > 0 ||
    adminManaged.length > 0 ||
    adminRemoved.length > 0 ||
    role !== member.role ||
    roleManagedBy !== member.roleManagedBy;
  return { role, roleManagedBy, join, update, leave, adminOf, adminManaged, adminRemoved, changed };
}

/** One entry for the audit log, in words: "Joined Payments (lead)", "Role Member → Admin". */
export interface PlanChange {
  action: "team.join" | "team.leave" | "team.update" | "role.change" | "unit.admin_added" | "unit.admin_managed" | "unit.admin_removed";
  teamId?: string;
  unitId?: string;
  from?: string;
  to?: string;
  lead?: boolean;
}

export function planChanges(plan: SyncPlan, member: MemberState): PlanChange[] {
  const out: PlanChange[] = [];
  for (const j of plan.join) out.push({ action: "team.join", teamId: j.teamId, lead: j.lead });
  for (const u of plan.update) out.push({ action: "team.update", teamId: u.teamId, lead: u.lead });
  for (const t of plan.leave) out.push({ action: "team.leave", teamId: t });
  for (const u of plan.adminOf) out.push({ action: "unit.admin_added", unitId: u });
  for (const u of plan.adminManaged) out.push({ action: "unit.admin_managed", unitId: u });
  for (const u of plan.adminRemoved) out.push({ action: "unit.admin_removed", unitId: u });
  if (plan.role !== member.role) out.push({ action: "role.change", from: member.role, to: plan.role });
  return out;
}

/** "These 14 people would join Payments": the effect of a set of rules on everyone we know the groups of. */
export interface RulePreview {
  teams: { teamId: string; join: string[]; leave: string[] }[];
  /** "2 people would become admins of Payments". */
  units: { unitId: string; add: string[]; remove: string[] }[];
  roles: { name: string; from: string; to: string }[];
}

export function previewRules(input: {
  providerId: string;
  rules: readonly GroupRule[];
  people: readonly { name: string; email: string; groups: readonly string[]; member: MemberState }[];
  defaults: readonly DomainRole[];
}): RulePreview {
  const teams = new Map<string, { join: string[]; leave: string[] }>();
  const at = (t: string) => teams.get(t) ?? teams.set(t, { join: [], leave: [] }).get(t)!;
  const units = new Map<string, { add: string[]; remove: string[] }>();
  const unitAt = (u: string) => units.get(u) ?? units.set(u, { add: [], remove: [] }).get(u)!;
  const roles: RulePreview["roles"] = [];
  for (const p of input.people) {
    const plan = planGroupSync({ providerId: input.providerId, groups: p.groups, rules: input.rules, member: p.member, defaultRole: defaultRoleFor(p.email, input.defaults) });
    for (const j of plan.join) at(j.teamId).join.push(p.name);
    for (const l of plan.leave) at(l).leave.push(p.name);
    for (const u of plan.adminOf) unitAt(u).add.push(p.name);
    for (const u of plan.adminRemoved) unitAt(u).remove.push(p.name);
    if (plan.role !== p.member.role) roles.push({ name: p.name, from: p.member.role, to: plan.role });
  }
  const byName = (a: string, b: string) => a.localeCompare(b);
  return {
    teams: [...teams].map(([teamId, v]) => ({ teamId, join: v.join.sort(byName), leave: v.leave.sort(byName) })),
    units: [...units].map(([unitId, v]) => ({ unitId, add: v.add.sort(byName), remove: v.remove.sort(byName) })),
    roles: roles.sort((a, b) => byName(a.name, b.name)),
  };
}
