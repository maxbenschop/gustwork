/**
 * Business units: delegated administration (docs/business-units.md). Pure
 * functions; the web app loads the actor and asks these what it may do where.
 *
 * The model:
 * - A unit is a set of teams. A workspace belongs to its team's unit; a model
 *   provider, environment or tool server belongs to the organization or to one unit.
 * - A unit admin holds `UNIT_ADMIN_PERMISSIONS` inside the units they
 *   administer, whatever their role. The grant adds nothing anywhere else:
 *   outside their units only their role counts, exactly as before.
 * - A role still applies to the whole organization. Owners and Admins manage
 *   every unit.
 */

import { check, checkUnitRole, type Actor, type AnyPermission, type Decision, type Role, type UnitInviteRules } from "./permissions";

/** What a unit admin may do inside their units. Roles, people joining or leaving the organization, sign-in and policy are not on the list. */
export const UNIT_ADMIN_PERMISSIONS = [
  "view_workspaces",
  "manage_workspaces",
  "manage_models",
  "manage_environments",
  "manage_tools",
  // Reviewers the unit owns (gustwork#220); the organization's presets and evals stay with roles.
  "manage_reviewers",
  "manage_members",
  "manage_budgets",
  "view_usage",
] as const satisfies readonly AnyPermission[];

const DELEGATED: ReadonlySet<AnyPermission> = new Set(UNIT_ADMIN_PERMISSIONS);

/**
 * Who owns the thing being read or changed. A team (and a workspace, through
 * its team) is named by `teamId`; a provider, environment, tool server or the
 * unit itself by `unitId`. Both null or missing: the organization owns it.
 */
export interface Owner {
  unitId?: string | null;
  teamId?: string | null;
}

/** The organization itself: what only a role can reach. */
export const ORGANIZATION: Owner = {};

const administers = (actor: Actor, owner: Owner) =>
  (!!owner.unitId && (actor.adminOf ?? []).includes(owner.unitId)) || (!!owner.teamId && (actor.adminTeams ?? []).includes(owner.teamId));

/** May `actor` use `permission` on something `owner` owns? Their role decides, or being an admin of the unit that owns it. */
export function checkIn(actor: Actor, permission: AnyPermission, owner: Owner): Decision {
  const byRole = check(actor, permission);
  if (byRole.allowed) return byRole;
  if (DELEGATED.has(permission) && administers(actor, owner)) return { allowed: true, reason: "You administer the business unit that owns it" };
  if ((actor.adminOf ?? []).length && DELEGATED.has(permission)) return { allowed: false, reason: "That belongs to the organization or to another business unit. You can change only what your own business unit owns." };
  return byRole;
}

export const canIn = (actor: Actor, permission: AnyPermission, owner: Owner) => checkIn(actor, permission, owner).allowed;

/**
 * May `actor` use `permission` somewhere at all? A quick refusal before
 * anything is loaded; `checkIn` must follow once the owner is known.
 */
export function checkAnywhere(actor: Actor, permission: AnyPermission): Decision {
  const byRole = check(actor, permission);
  if (byRole.allowed) return byRole;
  if (DELEGATED.has(permission) && (actor.adminOf ?? []).length) return { allowed: true, reason: "You administer a business unit" };
  return byRole;
}

export const canAnywhere = (actor: Actor, permission: AnyPermission) => checkAnywhere(actor, permission).allowed;

/**
 * The units `actor` may use `permission` in: null for all of them and the
 * organization's own things (their role), otherwise the units they administer.
 */
export function unitsFor(actor: Actor, permission: AnyPermission): readonly string[] | null {
  if (check(actor, permission).allowed) return null;
  return DELEGATED.has(permission) ? (actor.adminOf ?? []) : [];
}

/** The roles business units may give when the organization hasn't chosen (Admin > Policies). */
export const DEFAULT_UNIT_ROLES: readonly string[] = ["member", "viewer"];

/**
 * The role keys a unit's admin may invite people as or give them (gustwork#222): the
 * organization's list, else Member and Viewer. Admin and Owner never, whatever is stored.
 */
export function unitRoleKeys(policy: { unitRoles?: readonly string[] | null }): string[] {
  return (policy.unitRoles ?? DEFAULT_UNIT_ROLES).filter((k) => k !== "owner" && k !== "admin");
}

/** Someone whose role a unit's admin wants to change, with every team they are in. */
export interface UnitRoleTarget {
  id: string;
  name: string;
  role: Role;
  teams: readonly { id: string; name: string }[];
}

/**
 * May a unit's admin (without Manage members by role) change `target`'s role to `next`? Only
 * for someone whose teams are all in units they administer, from and to a role on the
 * organization's list, and never above their own role (gustwork#222). Someone in a team outside
 * stays with the organization: their role reaches that team too.
 */
export function checkUnitRoleChange(actor: Actor, target: UnitRoleTarget, next: Role, rules: UnitInviteRules): Decision {
  if (!(actor.adminOf ?? []).length) return check(actor, "manage_members");
  if (target.id === actor.id) return { allowed: false, reason: "You can't change your own role. Ask an organization admin." };
  if (!target.teams.length) return { allowed: false, reason: `${target.name} isn't in any team of your business unit. An organization admin can change their role.` };
  const outside = target.teams.filter((t) => !(actor.adminTeams ?? []).includes(t.id));
  if (outside.length) {
    return { allowed: false, reason: `${target.name} is also in ${outside.map((t) => t.name).join(", ")}, outside your business unit. An organization admin can change their role.` };
  }
  const from = checkUnitRole(actor, target.role, rules);
  if (!from.allowed) return { allowed: false, reason: `${target.name} is ${target.role.name}. ${from.reason}` };
  return checkUnitRole(actor, next, rules);
}

/** The cost centre a team's spend is charged to: its own, else its unit's. */
export function costCentreFor(team: { costCentre?: string | null } | null | undefined, unit: { costCentre?: string | null } | null | undefined): string | null {
  return team?.costCentre?.trim() || unit?.costCentre?.trim() || null;
}

/** A cost centre as typed: trimmed, at most 80 characters, or null when left empty. */
export function parseCostCentre(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  if (v.length > 80) throw new Error("A cost centre can be at most 80 characters.");
  return v || null;
}
