/**
 * Roles and permissions. Pure functions only: the web app loads the actor from
 * the database and asks these functions what it may do.
 *
 * The model, from docs/permissions.md:
 * - One role per person (built-in or custom). Roles never stack.
 * - Team membership with a per-team Lead flag widens a few scoped rules
 *   (a lead may cancel runs started by members of the teams they lead).
 * - Custom roles are a fixed list of permissions, built from a base role.
 */

import { guestTeamsOf, type WorkspaceGuest } from "./guests";

export const PERMISSION_GROUPS = [
  {
    id: "planning",
    label: "Planning",
    permissions: [
      { id: "view_workspaces", label: "View workspaces", description: "Open workspaces, sessions, plans and runs.", requires: [] },
      { id: "comment", label: "Comment", description: "Comment on and strike passages in plans, reply to and mention people in threads, and resolve them.", requires: ["view_workspaces"] },
      { id: "start_sessions", label: "Start sessions", description: "Ask the agent questions in a session. Starts model runs that cost money.", requires: ["view_workspaces"] },
      { id: "write_plans", label: "Write and revise plans", description: "Ask the agent to write a plan or a new version of one.", requires: ["start_sessions"] },
      { id: "approve_plans", label: "Approve plans", description: "Approve a plan version so it can be handed off.", requires: ["comment"] },
    ],
  },
  {
    id: "agents",
    label: "Agents and review",
    permissions: [
      { id: "hand_off", label: "Hand off to agents", description: "Send a plan to an agent that writes code and opens pull requests.", requires: ["start_sessions"] },
      {
        id: "hand_off_without_approval",
        label: "Hand off without approval",
        description: "Hand off a plan that hasn't met its workspace's approval rule. A reason is required and goes to the audit log.",
        requires: ["hand_off"],
      },
      {
        id: "hand_off_over_review_cap",
        label: "Start hand-offs over the review cap",
        description: "Start a hand-off that waits because its workspace has as many agent pull requests open as its cap allows. A reason is required and goes to the audit log.",
        requires: ["hand_off"],
      },
      { id: "cancel_runs", label: "Cancel runs", description: "Cancel your own runs. Team leads can also cancel their team's runs.", requires: ["view_workspaces"] },
      { id: "cancel_any_run", label: "Cancel anyone's runs", description: "Cancel any run in the organization.", requires: ["cancel_runs"] },
      { id: "take_over_runs", label: "Take over runs", description: "Open a terminal or editor in the sandbox of your own runs and take over from the agent. Team leads can also take over their team's runs.", requires: ["view_workspaces"] },
      { id: "take_over_any_run", label: "Take over anyone's runs", description: "Open a terminal or editor in the sandbox of any run in the organization.", requires: ["take_over_runs"] },
      { id: "review_pull_requests", label: "Review pull requests", description: "Start AI reviews of pull requests.", requires: ["start_sessions"] },
    ],
  },
  {
    id: "configuration",
    label: "Configuration",
    permissions: [
      { id: "manage_workspaces", label: "Manage workspaces", description: "Create workspaces and connect repositories.", requires: ["view_workspaces"] },
      { id: "manage_models", label: "Manage models", description: "Add, disable and remove model providers and their API keys.", requires: [] },
      { id: "manage_environments", label: "Manage environments", description: "Add and remove sandbox images agents run in.", requires: [] },
      { id: "manage_tools", label: "Manage tools", description: "Register and remove MCP tool servers.", requires: [] },
      { id: "manage_blueprints", label: "Manage blueprints", description: "Change the workflows agents follow.", requires: [] },
      { id: "manage_reviewers", label: "Manage reviewers", description: "Write reviewer prompt versions, build eval sets, run evals and promote a version. Evals call models and cost money.", requires: ["view_workspaces"] },
    ],
  },
  {
    id: "administration",
    label: "Administration",
    permissions: [
      { id: "manage_members", label: "Manage members and roles", description: "Add and remove people, change their role, manage teams and custom roles.", requires: [] },
      { id: "manage_budgets", label: "Manage budgets", description: "Set spend budgets and what happens when they are reached.", requires: ["view_usage"] },
      { id: "view_audit_log", label: "View audit log", description: "See and export who did what.", requires: [] },
      { id: "view_usage", label: "View usage", description: "See spend and usage.", requires: [] },
      { id: "view_system", label: "View system health", description: "See the install's health checks and run them again.", requires: [] },
    ],
  },
] as const satisfies readonly { id: string; label: string; permissions: readonly PermissionInfo[] }[];

interface PermissionInfo {
  id: string;
  label: string;
  description: string;
  requires: readonly string[];
}

/** Permissions a custom role can include. */
export type Permission = (typeof PERMISSION_GROUPS)[number]["permissions"][number]["id"];
/** Held by the Owner only; never part of a custom role. */
export const OWNER_ONLY = ["manage_sign_in", "manage_github", "transfer_ownership", "manage_organization"] as const;
export type OwnerPermission = (typeof OWNER_ONLY)[number];
export type AnyPermission = Permission | OwnerPermission;

export const PERMISSIONS: readonly (PermissionInfo & { id: Permission })[] = PERMISSION_GROUPS.flatMap((g): readonly (PermissionInfo & { id: Permission })[] => g.permissions);
const INFO = new Map<string, PermissionInfo>([
  ...PERMISSIONS.map((p) => [p.id, p] as const),
  ["manage_sign_in", { id: "manage_sign_in", label: "Manage sign-in", description: "Set up SSO and sign-in methods.", requires: [] }],
  ["manage_github", { id: "manage_github", label: "Connect GitHub", description: "Create, replace and remove Gustwork's GitHub App and its private key.", requires: [] }],
  ["transfer_ownership", { id: "transfer_ownership", label: "Transfer ownership", description: "Make someone else the owner.", requires: [] }],
  [
    "manage_organization",
    { id: "manage_organization", label: "Export and delete the organization", description: "Hosted: download the organization's data, delete the organization, and end Gustwork support's access early.", requires: [] },
  ],
]);

export const isPermission = (p: string): p is Permission => PERMISSIONS.some((x) => x.id === p);
export const permissionLabel = (p: AnyPermission) => INFO.get(p)?.label ?? p;

export const BUILTIN_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type BuiltinRole = (typeof BUILTIN_ROLES)[number];
export const isBuiltinRole = (r: string): r is BuiltinRole => (BUILTIN_ROLES as readonly string[]).includes(r);

const ALL = PERMISSIONS.map((p) => p.id);
const BUILTIN: Record<BuiltinRole, { label: string; plural: string; description: string; permissions: readonly AnyPermission[] }> = {
  owner: { label: "Owner", plural: "Owners", description: "Full access, including sign-in settings, the GitHub connection and transferring ownership.", permissions: [...ALL, ...OWNER_ONLY] },
  admin: { label: "Admin", plural: "Admins", description: "Full access except sign-in settings, the GitHub connection and ownership.", permissions: ALL },
  member: {
    label: "Member",
    plural: "Members",
    description: "Plans with the team and hands work to agents. Can't change settings.",
    permissions: ["view_workspaces", "comment", "start_sessions", "write_plans", "approve_plans", "hand_off", "cancel_runs", "take_over_runs", "review_pull_requests", "view_usage"],
  },
  viewer: { label: "Viewer", plural: "Viewers", description: "Reads and comments on plans and runs. Can't start anything that costs money.", permissions: ["view_workspaces", "comment"] },
};

export const builtinRole = (r: BuiltinRole) => BUILTIN[r];

/** A custom role as stored: a name and a permission list, built from a base role. */
export interface CustomRole {
  id: string;
  name: string;
  description: string;
  basedOn: BuiltinRole;
  permissions: readonly string[];
}

/** A resolved role: what the access checks work from. */
export interface Role {
  key: string; // "owner" | "admin" | "member" | "viewer" | custom role id
  name: string;
  builtin: boolean;
  permissions: ReadonlySet<AnyPermission>;
}

export function resolveRole(key: string, customRoles: readonly CustomRole[] = []): Role {
  if (isBuiltinRole(key)) return { key, name: BUILTIN[key].label, builtin: true, permissions: new Set(BUILTIN[key].permissions) };
  const custom = customRoles.find((r) => r.id === key);
  // A role that no longer exists grants nothing; deleting a held role requires a replacement, so this is a safety net.
  if (!custom) return { key, name: "Unknown role", builtin: false, permissions: new Set() };
  return { key, name: custom.name, builtin: false, permissions: new Set(normalizePermissions(custom.permissions)) };
}

/**
 * Adds every dependency of the given permissions and drops unknown or owner-only ones,
 * so a custom role is always internally consistent ("Hand off" brings "Start sessions").
 */
export function normalizePermissions(perms: readonly string[]): Permission[] {
  const out = new Set<Permission>();
  const add = (p: string) => {
    if (!isPermission(p) || out.has(p)) return;
    out.add(p);
    for (const dep of INFO.get(p)!.requires) add(dep);
  };
  perms.forEach(add);
  return ALL.filter((p) => out.has(p));
}

/** Permissions that turn on automatically when `p` is turned on. */
export function dependenciesOf(p: Permission): Permission[] {
  return normalizePermissions([p]).filter((x) => x !== p);
}

/** Permissions that must turn off when `p` is turned off. */
export function dependentsOf(p: Permission): Permission[] {
  return ALL.filter((x) => x !== p && dependenciesOf(x).includes(p));
}

/** Who is acting, with everything the checks need. Built by the web app from the database. */
export interface Actor {
  id: string;
  name: string;
  role: Role;
  /** Team ids this person belongs to. */
  teams: readonly string[];
  /** Team ids this person leads (a subset of `teams`). */
  leads: readonly string[];
  /** Business unit ids this person administers (units.ts). Missing: none. */
  adminOf?: readonly string[];
  /** Ids of the teams in those units. Missing: none. */
  adminTeams?: readonly string[];
}

export interface Decision {
  allowed: boolean;
  /** Why, in a sentence a person can read: "Role: Member" or "Viewers can't start sessions." */
  reason: string;
}

const roleNoun = (role: Role) => (role.builtin && isBuiltinRole(role.key) ? BUILTIN[role.key].plural : `People with the ${role.name} role`);
const verbPhrase = (p: AnyPermission) => {
  const l = permissionLabel(p);
  return l.charAt(0).toLowerCase() + l.slice(1);
};

export function check(actor: Actor, permission: AnyPermission): Decision {
  if (actor.role.permissions.has(permission)) return { allowed: true, reason: `Role: ${actor.role.name}` };
  return { allowed: false, reason: `${roleNoun(actor.role)} can't ${verbPhrase(permission)}.` };
}

export const can = (actor: Actor, permission: AnyPermission) => check(actor, permission).allowed;

/** A run, as far as cancelling it or taking it over is concerned. */
export interface RunOwnership {
  createdBy: string | null;
  /** Teams the run's creator belongs to. */
  creatorTeams: readonly string[];
}

/** Rules of the shape "Any / Own / leads: their team's runs". */
function checkOwnRun(actor: Actor, run: RunOwnership, own: Permission, any: Permission, verb: string): Decision {
  if (actor.role.permissions.has(any)) return { allowed: true, reason: `Role: ${actor.role.name}` };
  const base = check(actor, own);
  if (!base.allowed) return base;
  if (run.createdBy && run.createdBy === actor.id) return { allowed: true, reason: "You started this run" };
  const led = run.creatorTeams.find((t) => actor.leads.includes(t));
  if (led) return { allowed: true, reason: "You lead the team of the person who started it" };
  return { allowed: false, reason: `You can only ${verb} runs you started, or your team's runs if you lead the team.` };
}

/** "Cancel runs": Any (cancel_any_run) / Own / leads: their team's runs. */
export const checkCancelRun = (actor: Actor, run: RunOwnership) => checkOwnRun(actor, run, "cancel_runs", "cancel_any_run", "cancel");

/**
 * "Take over runs": Any (take_over_any_run) / Own / leads: their team's runs.
 * Covers everything that gives a person a shell in the run's sandbox: the browser
 * terminal, SSH and editor access, and taking over from the agent.
 */
export const checkTakeOverRun = (actor: Actor, run: RunOwnership) => checkOwnRun(actor, run, "take_over_runs", "take_over_any_run", "take over");

/** Thrown by server actions when a check fails. Its message is safe to show. */
export class ForbiddenError extends Error {
  readonly status = 403;
  constructor(reason: string) {
    super(reason);
    this.name = "ForbiddenError";
  }
}

export function assertAllowed(decision: Decision): void {
  if (!decision.allowed) throw new ForbiddenError(decision.reason);
}

/** Owners may assign any role; others only roles whose permissions they hold themselves, and never Owner. */
export function checkAssignRole(actor: Actor, target: Role): Decision {
  const manage = check(actor, "manage_members");
  if (!manage.allowed) return manage;
  if (target.key === "owner" && actor.role.key !== "owner") return { allowed: false, reason: "Only an owner can make someone an owner." };
  const missing = [...target.permissions].filter((p) => !actor.role.permissions.has(p));
  if (missing.length) return { allowed: false, reason: `You can't grant permissions you don't hold: ${missing.map(permissionLabel).join(", ")}.` };
  return { allowed: true, reason: `Role: ${actor.role.name}` };
}

/** Same rule for building a custom role: "You can't grant permissions you don't hold." */
export function checkGrantPermissions(actor: Actor, perms: readonly string[]): Decision {
  return checkAssignRole(actor, { key: "custom", name: "custom", builtin: false, permissions: new Set(normalizePermissions(perms)) });
}

/** Changing or removing someone who holds Owner, or demoting the last owner. */
export function checkChangeMember(actor: Actor, target: { id: string; role: string }, nextRole: string | null, ownerCount: number): Decision {
  const manage = check(actor, "manage_members");
  if (!manage.allowed) return manage;
  if (target.role === "owner" && actor.role.key !== "owner") return { allowed: false, reason: "Only an owner can change or remove an owner." };
  if (target.role === "owner" && nextRole !== "owner" && ownerCount <= 1) return { allowed: false, reason: "Gustwork needs at least one owner. Make someone else an owner first." };
  return { allowed: true, reason: `Role: ${actor.role.name}` };
}

/** "Changes from Member: added Approve plans; removed Comment." */
export function describeChanges(basedOn: BuiltinRole, perms: readonly string[]): { added: Permission[]; removed: Permission[] } {
  const base = new Set(BUILTIN[basedOn].permissions);
  const next = new Set(normalizePermissions(perms));
  return { added: ALL.filter((p) => next.has(p) && !base.has(p)), removed: ALL.filter((p) => base.has(p) && !next.has(p)) };
}

// ── Workspaces belong to teams ──────────────────────────────────────────────

/** A workspace, as far as seeing it is concerned. `teamName` only makes the refusal readable. */
export interface WorkspaceOwnership {
  teamId: string | null;
  teamName?: string | null;
  /** Guest teams (guests.ts, gustwork#221). Missing: none, or the caller didn't load them. */
  guests?: readonly WorkspaceGuest[];
}

/**
 * Workspaces are visible to the members of the team that owns them, and to everyone who can
 * manage workspaces (owners and admins), who need to see every workspace to assign it.
 * A workspace without a team is visible to those admins only. The admins of a business unit see
 * the workspaces of the unit's teams (units.ts), whatever their role.
 */
export function checkWorkspaceAccess(actor: Actor, ws: WorkspaceOwnership): Decision {
  if (ws.teamId && (actor.adminTeams ?? []).includes(ws.teamId)) return { allowed: true, reason: "You administer the business unit that owns it" };
  const base = check(actor, "view_workspaces");
  if (!base.allowed) return base;
  if (actor.role.permissions.has("manage_workspaces")) return { allowed: true, reason: `Role: ${actor.role.name}` };
  if (ws.teamId && actor.teams.includes(ws.teamId)) return { allowed: true, reason: `You're in ${ws.teamName ?? "the team that owns it"}` };
  const guest = guestTeamsOf(actor.teams, ws.guests)[0];
  if (guest) return { allowed: true, reason: `You're in ${guest.teamName ?? "a guest team"}, a guest team here` };
  if (!ws.teamId) return { allowed: false, reason: "This workspace isn't assigned to a team yet, so only admins can see it." };
  return { allowed: false, reason: `This workspace belongs to ${ws.teamName ?? "a team you're not in"}. Ask one of its leads or an admin to add you.` };
}

/**
 * Whether `actor` may start work in a workspace they can see: sessions, plans, hand-offs and
 * anything else that starts a run (their role decides which). Everyone who sees it may, except
 * people who see it only through guest teams at the View level (gustwork#221).
 */
export function checkWorkspaceWork(actor: Actor, ws: WorkspaceOwnership): Decision {
  const seen = checkWorkspaceAccess(actor, ws);
  if (!seen.allowed) return seen;
  if (ws.teamId && actor.teams.includes(ws.teamId)) return seen;
  if (actor.role.permissions.has("manage_workspaces") || (ws.teamId && (actor.adminTeams ?? []).includes(ws.teamId))) return seen;
  const guests = guestTeamsOf(actor.teams, ws.guests);
  if (guests.length === 0) return seen;
  if (guests[0]!.level === "hand_off") return seen;
  const name = guests[0]!.teamName ?? "Your team";
  return { allowed: false, reason: `${name} is a guest here with View access, so you can read and comment but not start work. Ask an admin to give ${name} Plan and hand off.` };
}

// ── Invitations ─────────────────────────────────────────────────────────────

/**
 * The team new people start in unless someone picks otherwise: the organization's only team, which
 * it gets when it is created (gustwork#315). With several teams there is no safe guess, and a team
 * that follows an identity provider's groups (`managed`) takes nobody by invitation: null for both.
 */
export function onlyTeamId(teams: readonly { id: string }[], managed: { has(id: string): boolean }): string | null {
  const [team, ...others] = teams;
  return team && others.length === 0 && !managed.has(team.id) ? team.id : null;
}

/** Roles a team lead (without "Manage members and roles") may invite people as. */
export const LEAD_INVITE_ROLES = ["member", "viewer"] as const;

/**
 * What the organization lets business units hand out (units.ts, `unitRoleKeys`), and which teams
 * are in a unit at all. Missing: the caller has no units to think about, so leads keep their rule.
 */
export interface UnitInviteRules {
  /** Role keys a unit's admin may invite people as or give them. Never Admin or Owner. */
  roles: readonly string[];
  /** Every team that is in some business unit. A lead invites into one only with a role on `roles` too. */
  teamsInUnits: ReadonlySet<string>;
  /** Role names by key, for refusals ("Member or Viewer"). */
  names?: ReadonlyMap<string, string>;
}

const orList = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "no role") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);
/** "Member or Viewer": the roles business units may give, by name. */
export const unitRoleNames = (rules: UnitInviteRules) => orList(rules.roles.map((k) => rules.names?.get(k) ?? (isBuiltinRole(k) ? BUILTIN[k].label : k)));

/** Permissions of `role` that `actor`'s own role lacks: nobody grants more than they hold. */
const beyond = (actor: Actor, role: Role): Decision | null => {
  const missing = [...role.permissions].filter((p) => !actor.role.permissions.has(p));
  return missing.length ? { allowed: false, reason: `You can't grant permissions you don't hold: ${missing.map(permissionLabel).join(", ")}.` } : null;
};

/** May a unit's admin give `role` at all? On the organization's list, never Admin or Owner, and within their own role. */
export function checkUnitRole(actor: Actor, role: Role, rules: UnitInviteRules): Decision {
  if (role.key === "owner" || role.key === "admin" || !rules.roles.includes(role.key)) {
    return { allowed: false, reason: rules.roles.length ? `Business units can give ${unitRoleNames(rules)}. An organization admin gives other roles.` : "The organization doesn't let business units give any role. An organization admin can change that under Policies." };
  }
  return beyond(actor, role) ?? { allowed: true, reason: "You administer the business unit" };
}

/**
 * Who may invite whom. People who can manage members invite anyone with a role they could
 * assign. A business unit's admins invite into their units' teams only, with a role the
 * organization lets units give (gustwork#222). Team leads invite into the teams they lead only,
 * as Member or Viewer, and only with permissions they hold themselves; in a unit's team, only
 * with a role the unit may give too, so making yourself a lead is no way around that list.
 */
export function checkInvite(actor: Actor, role: Role, teamIds: readonly string[], units?: UnitInviteRules): Decision {
  if (actor.role.permissions.has("manage_members")) return checkAssignRole(actor, role);
  const adminTeams = actor.adminTeams ?? [];
  const inUnit = (actor.adminOf ?? []).length > 0 && teamIds.length > 0 && teamIds.every((t) => adminTeams.includes(t));
  if (inUnit && units) return checkUnitRole(actor, role, units);
  if (actor.leads.length === 0) {
    if ((actor.adminOf ?? []).length) return { allowed: false, reason: "Business unit admins can invite people into their unit's teams only. Choose at least one, and only those." };
    return { allowed: false, reason: "Admins can invite and remove people." };
  }
  if (teamIds.length === 0 || teamIds.some((t) => !actor.leads.includes(t))) return { allowed: false, reason: "Leads can invite people into their own team only." };
  if (!(LEAD_INVITE_ROLES as readonly string[]).includes(role.key)) return { allowed: false, reason: "Leads can invite people as Member or Viewer." };
  if (units && teamIds.some((t) => units.teamsInUnits.has(t)) && !units.roles.includes(role.key)) {
    return { allowed: false, reason: units.roles.length ? `That team is in a business unit, which can give ${unitRoleNames(units)}.` : "That team is in a business unit, and the organization doesn't let business units give any role." };
  }
  return beyond(actor, role) ?? { allowed: true, reason: "You lead this team" };
}

/** Whether `actor` may invite anyone at all: shows or hides "Invite people". */
export function checkCanInvite(actor: Actor): Decision {
  if (actor.role.permissions.has("manage_members") || actor.leads.length > 0) return { allowed: true, reason: `Role: ${actor.role.name}` };
  if ((actor.adminOf ?? []).length) {
    return (actor.adminTeams ?? []).length ? { allowed: true, reason: "You administer a business unit" } : { allowed: false, reason: "Your business unit has no teams yet. Create one to invite people into it." };
  }
  return { allowed: false, reason: "Admins can invite and remove people. Team leads can invite people into their own team." };
}

/** Approving or declining a join request: admins, or leads of the team it asks to join. */
export function checkDecideJoinRequest(actor: Actor, request: { teamId: string | null }): Decision {
  if (actor.role.permissions.has("manage_members")) return { allowed: true, reason: `Role: ${actor.role.name}` };
  if (request.teamId && actor.leads.includes(request.teamId)) return { allowed: true, reason: "You lead the team they asked to join" };
  return { allowed: false, reason: "Admins, or leads of the team they asked to join, decide join requests." };
}

/** Transfer ownership: the owner hands it to an active admin, and becomes an admin. */
export function checkTransferOwnership(actor: Actor, target: { id: string; role: string; status?: string }): Decision {
  const base = check(actor, "transfer_ownership");
  if (!base.allowed) return { allowed: false, reason: "Only the owner can transfer ownership." };
  if (target.id === actor.id) return { allowed: false, reason: "Choose someone else." };
  if (target.status && target.status !== "active") return { allowed: false, reason: "Restore this person first." };
  if (target.role !== "admin") return { allowed: false, reason: "Ownership can only go to an Admin. Make them an Admin first." };
  return { allowed: true, reason: "Role: Owner" };
}

export { emailDomain, emailError, normalizeDomains, parseEmails } from "./emails";
