/**
 * Audit log: who did what, to what, from where (docs/audit-log.md).
 *
 * Pure functions only. The web app and the worker build events with
 * `auditEvent`, which writes the readable sentence at the time of the event
 * (so renamed objects and removed people keep the name they had then) and
 * strips anything that looks like a secret before it reaches the database.
 */

import { permissionLabel, type AnyPermission } from "./permissions";

export const AUDIT_SOURCES = ["web", "cli", "slack", "sso", "scim", "agent", "system"] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];
export const AUDIT_SOURCE_LABEL: Record<AuditSource, string> = { web: "Web", cli: "CLI", slack: "Slack", sso: "SSO", scim: "SCIM", agent: "Agent", system: "System" };

/** The filter chips on the audit log page, in order. */
export const AUDIT_CATEGORIES = [
  { id: "people", label: "People and roles" },
  { id: "sign_in", label: "Sign-in" },
  { id: "settings", label: "Keys and settings" },
  { id: "plans", label: "Plans and hand-offs" },
  { id: "runs", label: "Runs" },
  { id: "budgets", label: "Budgets" },
  { id: "access", label: "Access and exports" },
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number]["id"];

export interface AuditChange {
  field: string;
  before: string | null;
  after: string | null;
}

export interface AuditTarget {
  type: string;
  id?: string | null;
  /** The name the object had at the time. */
  name: string;
}

export interface AuditActor {
  /** Null for the system. */
  id: string | null;
  name: string;
  kind: "person" | "agent" | "system";
}

export const SYSTEM_ACTOR: AuditActor = { id: null, name: "System", kind: "system" };

type Data = Record<string, unknown>;
interface Ctx {
  target: string;
  changes: readonly AuditChange[];
  data: Data;
}

const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const change = (c: Ctx, field: string) => c.changes.find((x) => x.field === field);
const n = (v: unknown) => Number(v ?? 0).toLocaleString("en");
/** ", adding the GitHub downloads and Prisma presets": egress presets an environment save added (`data.presets`). */
const presetWords = (c: Ctx) => {
  const p = Array.isArray(c.data.presets) ? c.data.presets.map(String) : [];
  if (!p.length) return "";
  const names = p.length === 1 ? p[0] : `${p.slice(0, -1).join(", ")} and ${p.at(-1)}`;
  return `, adding the ${names} ${p.length === 1 ? "preset" : "presets"}`;
};
/** "the workspace API", "the session Fix login", "Ana Ruiz's work": what a legal hold is on. */
const holdTarget = (c: Ctx) => (c.data.kind === "person" ? `${c.target}'s work` : `the ${str(c.data.kind)} ${c.target}`);
/** How someone signed in, as the audit log says it: "Signed in with a passkey". Keyed by the session's method. */
export const SIGN_IN_METHOD_WORDS: Readonly<Record<string, string>> = {
  setup: "by finishing first-run setup",
  email_link: "with an email link",
  email_code: "with an email code",
  cli_link: "with a link from gustwork auth link",
  invite: "by accepting an invitation",
  oidc: "with single sign-on (OIDC)",
  saml: "with single sign-on (SAML)",
  passkey: "with a passkey",
  github: "with GitHub",
};
const plural = (count: unknown, one: string, many: string) => `${n(count)} ${Number(count) === 1 ? one : many}`;
/** "2 sessions, 1 passkey and the GitHub link", leaving out empty parts. */
const together = (parts: string[]) => {
  const some = parts.filter(Boolean);
  return some.length < 2 ? (some[0] ?? "") : `${some.slice(0, -1).join(", ")} and ${some.at(-1)}`;
};

/** "2 tool calls (github.create_issue, slack.post)", from the `calls` an answer approved or denied. */
function toolCallWords(calls: unknown): string {
  const list = Array.isArray(calls) ? calls.map((c) => `${str((c as { server?: unknown }).server)}.${str((c as { tool?: unknown }).tool)}`) : [];
  const names = [...new Set(list)];
  return `${plural(list.length, "tool call", "tool calls")}${names.length ? ` (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""})` : ""}`;
}
const AFTER_CLOSE_WORDS: Readonly<Record<string, string>> = { drop: "drop its changes from the later steps", keep: "keep its changes in the later steps", close: "close the later steps" };
/** Whose figures an export held: the whole organization's, or only some business units'. */
const scopeWords = (scope: unknown) => (scope === "units" ? "their business units'" : "the organization's");

/**
 * Every action Gustwork records. `label` names the action in the filter;
 * `sentence` is what the table shows, written for people (not IDs).
 * Some actions (sign-in, approvals, budgets) are catalogued ahead of the
 * features that will record them, so the filters and docs already know them.
 */
export const AUDIT_ACTIONS = {
  // People and roles
  "member.added": { category: "people", label: "Person added", sentence: (c: Ctx) => `Added ${c.target} as ${str(c.data.role)}` },
  "member.role_changed": {
    category: "people",
    label: "Role changed",
    sentence: (c: Ctx) => `Changed ${c.target}'s role from ${change(c, "Role")?.before ?? "?"} to ${change(c, "Role")?.after ?? "?"}`,
  },
  "member.removed": {
    category: "people",
    label: "Person removed",
    sentence: (c: Ctx) => `Removed ${c.target} from the organization${Number(c.data.runsCancelled) > 0 ? ` and cancelled ${plural(c.data.runsCancelled, "run", "runs")}` : ""}`,
  },
  "member.restored": { category: "people", label: "Person restored", sentence: (c: Ctx) => `Restored ${c.target} as ${str(c.data.role)}` },
  "member.teams_changed": { category: "people", label: "Teams changed", sentence: (c: Ctx) => `Changed ${c.target}'s teams` },
  "member.invited": {
    category: "people",
    label: "Person invited",
    sentence: (c: Ctx) => `Invited ${c.target} as ${str(c.data.role)}${Array.isArray(c.data.teams) && c.data.teams.length ? ` to ${c.data.teams.join(", ")}` : ""}`,
  },
  "member.joined": {
    category: "people",
    label: "Person joined",
    sentence: (c: Ctx) => `Joined as ${str(c.data.role)} ${str(c.data.via) === "link" ? "through the invite link" : "by accepting an invitation"}`,
  },
  "invite.resent": { category: "people", label: "Invitation resent", sentence: (c: Ctx) => `Resent the invitation to ${c.target}` },
  "invite.revoked": { category: "people", label: "Invitation revoked", sentence: (c: Ctx) => `Revoked the invitation to ${c.target}` },
  "invite_link.changed": { category: "people", label: "Invite link changed", sentence: () => "Changed the invite link settings" },
  "invite_link.reset": { category: "people", label: "Invite link reset", sentence: () => "Reset the invite link; the old link stopped working" },
  "join_request.approved": { category: "people", label: "Join request approved", sentence: (c: Ctx) => `Approved ${c.target}'s request to join${c.data.team ? ` ${str(c.data.team)}` : ""}` },
  "join_request.declined": { category: "people", label: "Join request declined", sentence: (c: Ctx) => `Declined ${c.target}'s request to join` },
  "ownership.transferred": { category: "people", label: "Ownership transferred", sentence: (c: Ctx) => `Transferred ownership to ${c.target}` },
  "unit.created": { category: "people", label: "Business unit created", sentence: (c: Ctx) => `Created the business unit ${c.target}` },
  "unit.updated": { category: "people", label: "Business unit changed", sentence: (c: Ctx) => `Changed the business unit ${c.target}` },
  "unit.deleted": { category: "people", label: "Business unit deleted", sentence: (c: Ctx) => `Deleted the business unit ${c.target}` },
  "unit.admin_added": { category: "people", label: "Business unit admin added", sentence: (c: Ctx) => `Made ${str(c.data.person)} an admin of ${c.target}` },
  "unit.admin_removed": { category: "people", label: "Business unit admin removed", sentence: (c: Ctx) => `Removed ${str(c.data.person)} as an admin of ${c.target}` },
  "unit.member_removed": {
    category: "people",
    label: "Removed from business unit",
    sentence: (c: Ctx) => `Removed ${str(c.data.person)} from ${c.target}${Array.isArray(c.data.teams) && c.data.teams.length ? ` (${c.data.teams.join(", ")})` : ""}`,
  },
  "unit.access_changed": {
    category: "access",
    label: "Business unit sharing changed",
    sentence: (c: Ctx) => `Changed which of the organization's models, environments and tools ${c.target} may use`,
  },
  "unit.repository_added": { category: "access", label: "Business unit repository added", sentence: (c: Ctx) => `Gave ${c.target} the repositories ${str(c.data.pattern)}` },
  "unit.repository_removed": { category: "access", label: "Business unit repository removed", sentence: (c: Ctx) => `Took the repositories ${str(c.data.pattern)} from ${c.target}` },
  "unit.repo_sharing_changed": { category: "access", label: "Business unit repository sharing changed", sentence: (c: Ctx) => `Changed which of the organization's repositories ${c.target} may use` },
  "team.unit_changed": {
    category: "people",
    label: "Team moved between business units",
    sentence: (c: Ctx) => `Moved the team ${c.target} from ${change(c, "Business unit")?.before ?? "?"} to ${change(c, "Business unit")?.after ?? "?"}`,
  },
  "team.cost_centre_changed": {
    category: "budgets",
    label: "Team cost centre changed",
    sentence: (c: Ctx) => `Changed the cost centre of ${c.target} from ${change(c, "Cost centre")?.before ?? "?"} to ${change(c, "Cost centre")?.after ?? "?"}`,
  },
  "policy.changed": { category: "settings", label: "Organization policy changed", sentence: () => "Changed the organization's policies" },
  "team.created": { category: "people", label: "Team created", sentence: (c: Ctx) => `Created the team ${c.target}` },
  "team.deleted": { category: "people", label: "Team deleted", sentence: (c: Ctx) => `Deleted the team ${c.target}` },
  "team.renamed": { category: "people", label: "Team renamed", sentence: (c: Ctx) => `Renamed the team ${change(c, "Name")?.before ?? "?"} to ${c.target}` },
  "team.run_limit_changed": {
    category: "people",
    label: "Team run limit changed",
    sentence: (c: Ctx) => `Set ${c.target}'s runs at once to ${change(c, "Runs at once")?.after?.toLowerCase() ?? "?"}`,
  },
  "team.review_cap_changed": {
    category: "people",
    label: "Team review cap changed",
    sentence: (c: Ctx) => `Set ${c.target}'s cap on open agent pull requests to ${change(c, "Open agent pull requests awaiting review")?.after?.toLowerCase() ?? "?"}`,
  },
  "team.member_added": {
    category: "people",
    label: "Added to team",
    sentence: (c: Ctx) => `Added ${str(c.data.person)} to ${c.target}${c.data.lead ? " as lead" : ""}`,
  },
  "team.member_removed": { category: "people", label: "Removed from team", sentence: (c: Ctx) => `Removed ${str(c.data.person)} from ${c.target}` },
  "team.lead_changed": {
    category: "people",
    label: "Team lead changed",
    sentence: (c: Ctx) => (c.data.lead ? `Made ${str(c.data.person)} a lead of ${c.target}` : `Removed ${str(c.data.person)} as a lead of ${c.target}`),
  },
  "role.created": { category: "people", label: "Custom role created", sentence: (c: Ctx) => `Created the custom role ${c.target}` },
  "role.updated": { category: "people", label: "Custom role changed", sentence: (c: Ctx) => `Changed the custom role ${c.target}` },
  "role.deleted": {
    category: "people",
    label: "Custom role deleted",
    sentence: (c: Ctx) => `Deleted the custom role ${c.target}${c.data.movedTo ? ` and moved ${plural(c.data.moved, "person", "people")} to ${str(c.data.movedTo)}` : ""}`,
  },

  // Sign-in
  "sign_in.succeeded": { category: "sign_in", label: "Signed in", sentence: (c: Ctx) => `Signed in${SIGN_IN_METHOD_WORDS[str(c.data.method)] ? ` ${SIGN_IN_METHOD_WORDS[str(c.data.method)]}` : ""}` },
  "sign_in.failed": {
    category: "sign_in",
    label: "Sign-in failed",
    sentence: (c: Ctx) => `Failed to sign in as ${c.target}${SIGN_IN_METHOD_WORDS[str(c.data.method)] ? ` ${SIGN_IN_METHOD_WORDS[str(c.data.method)]}` : ""}`,
  },
  "passkey.added": { category: "sign_in", label: "Passkey added", sentence: (c: Ctx) => `Added the passkey ${c.target}` },
  "passkey.renamed": { category: "sign_in", label: "Passkey renamed", sentence: (c: Ctx) => `Renamed the passkey ${str(change(c, "Name")?.before) || c.target} to ${c.target}` },
  "passkey.removed": { category: "sign_in", label: "Passkey removed", sentence: (c: Ctx) => `Removed the passkey ${c.target}` },
  "github.account_linked": { category: "sign_in", label: "GitHub account linked", sentence: (c: Ctx) => `Linked the GitHub account ${c.target}` },
  "github.account_unlinked": { category: "sign_in", label: "GitHub account unlinked", sentence: (c: Ctx) => `Unlinked the GitHub account ${c.target}` },
  "sign_in.act_as": { category: "sign_in", label: "Viewed as someone else", sentence: (c: Ctx) => `Switched to viewing Gustwork as ${c.target} (development only)` },
  "sign_in.signed_out_elsewhere": { category: "sign_in", label: "Signed out other sessions", sentence: (c: Ctx) => `Signed out of ${plural(c.data.count, "other session", "other sessions")}` },
  "sign_in.signed_out_everywhere": { category: "sign_in", label: "Signed out everywhere", sentence: (c: Ctx) => `Signed ${c.target} out on every device` },
  "sign_in.earlier_access_ended": {
    category: "sign_in",
    label: "Earlier access ended",
    sentence: (c: Ctx) =>
      `Signed in with ${str(c.data.provider)} for the first time, which ended ${together([
        Number(c.data.sessions) ? plural(c.data.sessions, "session", "sessions") : "",
        Number(c.data.passkeys) ? plural(c.data.passkeys, "passkey", "passkeys") : "",
        Number(c.data.githubAccounts) ? "the GitHub link" : "",
        Number(c.data.cliLogins) ? plural(c.data.cliLogins, "CLI sign-in", "CLI sign-ins") : "",
        Number(c.data.sandboxAccess) ? "sandbox access" : "",
      ])} from before`,
  },
  "sign_in.link_issued": { category: "sign_in", label: "Sign-in link issued on the server", sentence: (c: Ctx) => `Issued a sign-in link for ${c.target} with gustwork auth link` },
  "secrets.rotated": {
    category: "settings",
    label: "Encryption keys rotated",
    sentence: (c: Ctx) => `Rotated the encryption keys with gustwork secrets rotate${Number(c.data.reencrypted ?? 0) > 0 ? `; ${plural(c.data.reencrypted, "stored secret", "stored secrets")} re-encrypted` : ""}`,
  },
  "setup.completed": { category: "sign_in", label: "Gustwork set up", sentence: (c: Ctx) => `${c.data.via === "sign_up" ? "Signed up" : "Set up Gustwork"} for ${c.target}${c.data.via === "environment" ? " from GUSTWORK_OWNER_EMAIL" : ""}` },
  "setup.step_completed": { category: "settings", label: "Setup step completed", sentence: (c: Ctx) => `Completed the setup step “${c.target}”` },
  "setup.step_skipped": { category: "settings", label: "Setup step skipped", sentence: (c: Ctx) => `Skipped the setup step “${c.target}”` },
  "trial.started": { category: "settings", label: "Trial started", sentence: (c: Ctx) => `Started the trial with the GitHub account ${c.target}` },
  "trial.refused": { category: "settings", label: "Trial not started", sentence: (c: Ctx) => `Tried to start the trial with the GitHub account ${c.target}, which ${c.data.reason === "used" ? "already started another trial" : "couldn't start one"}` },
  "setup.step_reopened": { category: "settings", label: "Setup step reopened", sentence: (c: Ctx) => `Reopened the setup step “${c.target}”` },
  "setup.checklist_hidden": { category: "settings", label: "Setup checklist hidden", sentence: () => "Hid the setup checklist from Home" },
  "setup.checklist_shown": { category: "settings", label: "Setup checklist shown", sentence: () => "Showed the setup checklist on Home again" },
  "github.app_created": { category: "settings", label: "GitHub App created", sentence: (c: Ctx) => `Created and connected the GitHub App ${c.target}` },
  "github.webhook_added": { category: "settings", label: "GitHub webhook added", sentence: (c: Ctx) => `Pointed the GitHub App ${c.target}'s webhook at ${str(c.data.url)}` },
  "github.app_disconnected": { category: "settings", label: "GitHub App disconnected", sentence: (c: Ctx) => `Disconnected the GitHub App ${c.target}` },
  "gitlab.connected": { category: "settings", label: "GitLab connected", sentence: (c: Ctx) => `Connected GitLab at ${c.target}${c.data.username ? ` as ${str(c.data.username)}` : ""}` },
  "gitlab.disconnected": { category: "settings", label: "GitLab disconnected", sentence: (c: Ctx) => `Disconnected GitLab at ${c.target}` },
  "azure_devops.connected": { category: "settings", label: "Azure DevOps connected", sentence: (c: Ctx) => `Connected Azure DevOps at ${c.target}${c.data.username ? ` as ${str(c.data.username)}` : ""}` },
  "azure_devops.disconnected": { category: "settings", label: "Azure DevOps disconnected", sentence: (c: Ctx) => `Disconnected Azure DevOps at ${c.target}` },
  "bitbucket.connected": { category: "settings", label: "Bitbucket connected", sentence: (c: Ctx) => `Connected Bitbucket at ${c.target}${c.data.username ? ` as ${str(c.data.username)}` : ""}` },
  "bitbucket.disconnected": { category: "settings", label: "Bitbucket disconnected", sentence: (c: Ctx) => `Disconnected Bitbucket at ${c.target}` },
  // HALL-50: hosted GitHub App installations held by organizations.
  "github.installation_claimed": { category: "settings", label: "GitHub installation claimed", sentence: (c: Ctx) => `Connected the GitHub App installation on ${c.target}${c.data.approvedBy ? `, approved by @${str(c.data.approvedBy)}` : ""}` },
  "github.installation_refused": {
    category: "settings",
    label: "GitHub installation not claimed",
    sentence: (c: Ctx) => `Tried to connect the GitHub App installation on ${c.target}, which ${c.data.reason === "taken" ? "another organization holds" : c.data.reason === "not_admin" ? "needs an owner of that GitHub account" : "GitHub hasn't reported yet"}`,
  },
  "github.installation_released": { category: "settings", label: "GitHub installation released", sentence: (c: Ctx) => `Let go of the GitHub App installation on ${c.target}` },
  "github.installation_moved": {
    category: "settings",
    label: "GitHub installation moved",
    sentence: (c: Ctx) => `Moved the GitHub App installation on ${c.target} ${c.data.direction === "in" ? "to this organization" : "to another organization"}`,
  },
  "github.approval_link_created": { category: "settings", label: "GitHub approval link made", sentence: (c: Ctx) => `Made a link for an owner of ${c.target} to approve connecting its GitHub App installation` },
  "sso.provider_added": { category: "sign_in", label: "SSO provider added", sentence: (c: Ctx) => `Added the single sign-on provider ${c.target}` },
  "sso.provider_tested": { category: "sign_in", label: "SSO test passed", sentence: (c: Ctx) => `Passed a test sign-in with ${c.target}` },
  "sso.provider_enabled": { category: "sign_in", label: "SSO provider enabled", sentence: (c: Ctx) => `Enabled sign-in with ${c.target}` },
  "sso.provider_disabled": { category: "sign_in", label: "SSO provider disabled", sentence: (c: Ctx) => `Disabled sign-in with ${c.target}` },
  "sso.metadata_refreshed": { category: "sign_in", label: "SAML metadata refreshed", sentence: (c: Ctx) => `Refreshed the SAML metadata of ${c.target}` },
  "sso.provider_deleted": { category: "sign_in", label: "SSO provider removed", sentence: (c: Ctx) => `Removed the single sign-on provider ${c.target}` },
  "sign_in.settings_changed": { category: "sign_in", label: "Sign-in settings changed", sentence: () => "Changed the sign-in settings" },
  "email.settings_added": { category: "sign_in", label: "Email set up", sentence: () => "Set up the mail server for sign-in links, invites and notifications" },
  "email.settings_changed": { category: "sign_in", label: "Email settings changed", sentence: () => "Changed the mail server settings" },
  "email.settings_removed": { category: "sign_in", label: "Email settings removed", sentence: () => "Removed the mail server settings" },
  "email.test_sent": { category: "sign_in", label: "Test email sent", sentence: (c: Ctx) => `Sent a test email to ${str(c.data.to)}` },
  "sign_in.break_glass": {
    category: "sign_in",
    label: "Break-glass sign-in",
    sentence: (c: Ctx) => `Signed in ${SIGN_IN_METHOD_WORDS[str(c.data.method)] ?? "with an email link"} although ${str(c.data.domain)} requires single sign-on (owner break-glass)`,
  },
  "sign_in.sso_required": {
    category: "sign_in",
    label: "Sign-in refused (SSO required)",
    sentence: (c: Ctx) => `Refused a sign-in ${SIGN_IN_METHOD_WORDS[str(c.data.method)] ?? "with an email link"} for ${c.target}: ${str(c.data.domain)} requires single sign-on`,
  },
  "domain.added": { category: "sign_in", label: "Domain added", sentence: (c: Ctx) => `Added the domain ${c.target} for verification` },
  "domain.verified": { category: "sign_in", label: "Domain verified", sentence: (c: Ctx) => `Verified the domain ${c.target} with its DNS TXT record` },
  "domain.removed": { category: "sign_in", label: "Domain removed", sentence: (c: Ctx) => `Removed the domain ${c.target}` },
  "domain.sso_required": {
    category: "sign_in",
    label: "Require SSO changed",
    sentence: (c: Ctx) => (c.data.requireSso ? `Required single sign-on for ${c.target}${c.data.sessionsEnded ? `, ending ${plural(c.data.sessionsEnded, "session", "sessions")} that didn't use it` : ""}` : `Stopped requiring single sign-on for ${c.target}`),
  },
  "scim.token_created": { category: "sign_in", label: "SCIM token created", sentence: (c: Ctx) => `Created a SCIM token for ${c.target}` },
  "scim.token_revoked": { category: "sign_in", label: "SCIM token revoked", sentence: (c: Ctx) => `Revoked a SCIM token for ${c.target}` },
  "scim.user_created": { category: "people", label: "Person provisioned (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} added ${c.target} as ${str(c.data.role)}` },
  "scim.user_linked": { category: "people", label: "Person linked (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} took over provisioning ${c.target}` },
  "scim.user_updated": { category: "people", label: "Person updated (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} updated ${c.target}` },
  "scim.user_reactivated": { category: "people", label: "Person reactivated (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} reactivated ${c.target}` },
  "scim.user_deprovisioned": {
    category: "people",
    label: "Person deprovisioned (SCIM)",
    sentence: (c: Ctx) =>
      `${str(c.data.provider)} deactivated ${c.target}: ${plural(c.data.sessions, "session", "sessions")} and ${plural(c.data.cliLogins, "CLI login", "CLI logins")} revoked, ${plural(c.data.teams, "team", "teams")} left, ${c.data.unitAdmins ? `${plural(c.data.unitAdmins, "business unit admin flag", "business unit admin flags")} removed, ` : ""}runs ${c.data.runs === "cancel" ? `cancelled (${n(c.data.runsCancelled)})` : "left to finish"}`,
  },
  "scim.group_created": { category: "people", label: "Group pushed (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} pushed the group ${c.target}` },
  "scim.group_updated": { category: "people", label: "Group changed (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} changed the group ${c.target}` },
  "scim.group_deleted": { category: "people", label: "Group deleted (SCIM)", sentence: (c: Ctx) => `${str(c.data.provider)} deleted the group ${c.target}` },
  // Group mappings (docs/sign-in.md). The target is the identity provider, or the person a sign-in changed.
  "sso.groups_settings_changed": { category: "sign_in", label: "SSO group settings changed", sentence: (c: Ctx) => `Changed how ${c.target} reports groups` },
  "sso.domain_role_set": {
    category: "sign_in",
    label: "SSO domain role set",
    sentence: (c: Ctx) => `Set people from ${str(c.data.domain)} to fall back to ${str(c.data.role)} under ${c.target}`,
  },
  "sso.domain_role_removed": { category: "sign_in", label: "SSO domain role removed", sentence: (c: Ctx) => `Removed the fallback role for ${str(c.data.domain)} under ${c.target}` },
  "sso.group_mapping_added": { category: "sign_in", label: "Group mapping added", sentence: (c: Ctx) => `Mapped the ${c.target} group ${str(c.data.group)} to ${str(c.data.to)}` },
  "sso.group_mapping_removed": {
    category: "sign_in",
    label: "Group mapping removed",
    sentence: (c: Ctx) => `Removed the mapping of the ${c.target} group ${str(c.data.group)} to ${str(c.data.to)}`,
  },
  "sso.groups_unreadable": {
    category: "sign_in",
    label: "Groups unreadable",
    sentence: (c: Ctx) => `Couldn't read ${c.target}'s groups from ${str(c.data.provider)}, so teams, roles and business unit admin flags from group mappings were removed`,
  },
  "sso.team_joined": {
    category: "people",
    label: "Joined a team via SSO group",
    sentence: (c: Ctx) => `${c.target} joined ${str(c.data.team)}${c.data.lead ? " as lead" : ""} via ${str(c.data.provider)}`,
  },
  "sso.team_managed": {
    category: "people",
    label: "Team membership now from SSO group",
    sentence: (c: Ctx) => `${c.target}'s membership of ${str(c.data.team)} is now managed by ${str(c.data.provider)}${c.data.lead ? " (lead)" : ""}`,
  },
  "sso.team_left": {
    category: "people",
    label: "Left a team via SSO group",
    sentence: (c: Ctx) => `${c.target} left ${str(c.data.team)}: no longer in a mapped ${str(c.data.provider)} group`,
  },
  "sso.unit_admin_added": {
    category: "people",
    label: "Business unit admin via SSO group",
    sentence: (c: Ctx) => `${c.target} became an admin of ${str(c.data.unit)} via ${str(c.data.provider)}`,
  },
  "sso.unit_admin_managed": {
    category: "people",
    label: "Business unit admin now from SSO group",
    sentence: (c: Ctx) => `${c.target}'s admin flag on ${str(c.data.unit)} is now managed by ${str(c.data.provider)}`,
  },
  "sso.unit_admin_removed": {
    category: "people",
    label: "Business unit admin removed via SSO group",
    sentence: (c: Ctx) => `${c.target} is no longer an admin of ${str(c.data.unit)}: no longer in a mapped ${str(c.data.provider)} group`,
  },
  "sso.role_changed": {
    category: "people",
    label: "Role changed via SSO group",
    sentence: (c: Ctx) => `Changed ${c.target}'s role from ${str(c.data.from)} to ${str(c.data.to)} via ${str(c.data.provider)}`,
  },

  // Keys and settings
  "provider.added": {
    category: "settings",
    label: "Model provider added",
    sentence: (c: Ctx) => `Added the model provider ${c.target}${c.data.keyLast4 ? ` with a key ending in ${str(c.data.keyLast4)}` : ""}`,
  },
  "provider.enabled": { category: "settings", label: "Model provider enabled", sentence: (c: Ctx) => `Enabled the model provider ${c.target}` },
  "provider.disabled": { category: "settings", label: "Model provider disabled", sentence: (c: Ctx) => `Disabled the model provider ${c.target}` },
  "provider.deleted": { category: "settings", label: "Model provider removed", sentence: (c: Ctx) => `Removed the model provider ${c.target}` },
  "provider.updated": { category: "settings", label: "Model provider changed", sentence: (c: Ctx) => `Changed the model provider ${c.target}` },
  "provider.routing_changed": {
    category: "settings",
    label: "Model routing changed",
    sentence: (c: Ctx) => `Changed the fallbacks or prices of the model provider ${c.target}`,
  },
  "tool.added": { category: "settings", label: "Tool server added", sentence: (c: Ctx) => `Added the tool server ${c.target}` },
  "tool.deleted": { category: "settings", label: "Tool server removed", sentence: (c: Ctx) => `Removed the tool server ${c.target}` },
  "tool.updated": { category: "settings", label: "Tool server changed", sentence: (c: Ctx) => `Changed the tool server ${c.target}` },
  // HALL-63: `gustwork config apply` and the admin API. One event however many objects changed; `changes` lists them.
  "config.applied": { category: "settings", label: "Configuration applied", sentence: (c: Ctx) => `Applied configuration${c.data.summary ? `: ${str(c.data.summary)}` : ""}` },
  "config.exported": { category: "access", label: "Configuration exported", sentence: () => "Exported the configuration as code" },
  "code_search.backend_changed": { category: "settings", label: "Code search backend changed", sentence: (c: Ctx) => `Set code search to ${c.target}` },
  "code_search.repo_excluded": { category: "settings", label: "Repository excluded from code search", sentence: (c: Ctx) => `Excluded ${c.target} from code search` },
  "code_search.repo_included": { category: "settings", label: "Repository included in code search", sentence: (c: Ctx) => `Included ${c.target} in code search again` },
  "environment.added": { category: "settings", label: "Environment added", sentence: (c: Ctx) => `Added the environment ${c.target}${presetWords(c)}` },
  "environment.updated": { category: "settings", label: "Environment changed", sentence: (c: Ctx) => `Changed the environment ${c.target}` },
  "environment.hosts_changed": {
    category: "settings",
    label: "Environment hosts changed",
    // Presets the save added in full (Admin → Environments), named so the log says why the hosts came.
    sentence: (c: Ctx) => `Changed the hosts ${c.target} may reach${presetWords(c)}`,
  },
  "environment.files_changed": { category: "settings", label: "Environment config files changed", sentence: (c: Ctx) => `Changed the config files of ${c.target}` },
  "environment.warm_pool_changed": {
    category: "settings",
    label: "Environment warm pool changed",
    sentence: (c: Ctx) => `Changed the warm pool and repo snapshots of ${c.target}`,
  },
  "environment.rate_changed": { category: "settings", label: "Environment sandbox cost changed", sentence: (c: Ctx) => `Changed the sandbox cost per hour of ${c.target}` },
  "environment.default_changed": { category: "settings", label: "Default environment changed", sentence: (c: Ctx) => `Made ${c.target} the default environment` },
  "environment.deleted": { category: "settings", label: "Environment removed", sentence: (c: Ctx) => `Removed the environment ${c.target}` },
  "workspace.created": { category: "settings", label: "Workspace created", sentence: (c: Ctx) => `Created the workspace ${c.target} for ${str(c.data.repo)}` },
  "workspace.updated": { category: "settings", label: "Workspace changed", sentence: (c: Ctx) => `Changed the workspace ${c.target}` },
  "workspace.deleted": { category: "settings", label: "Workspace deleted", sentence: (c: Ctx) => `Deleted the workspace ${c.target} for ${str(c.data.repo)}` },
  "workspace.approvals_changed": { category: "settings", label: "Plan approval rule changed", sentence: (c: Ctx) => `Changed the plan approval rule for ${c.target}` },
  "organization.plan_approvals_chosen": {
    category: "settings",
    label: "Default plan approval rule chosen",
    sentence: (c: Ctx) => `Chose that plans in ${c.target} ${Number(c.data.required) > 0 ? "need a teammate's approval" : "don't need approval"} before an agent starts, in workspaces left on Automatic`,
  },
  "workspace.docs_connected": {
    category: "settings",
    label: "Docs source connected",
    sentence: (c: Ctx) => `Connected the docs source ${str(c.data.source)} to ${c.target}`,
  },
  "workspace.docs_reconnected": {
    category: "settings",
    label: "Docs source reconnected",
    sentence: (c: Ctx) => `Signed in again to the docs source ${str(c.data.source)} of ${c.target}`,
  },
  "workspace.docs_disconnected": {
    category: "settings",
    label: "Docs source disconnected",
    sentence: (c: Ctx) => `Disconnected the docs source ${str(c.data.source)} from ${c.target} and deleted its index`,
  },
  "reviewer.created": { category: "settings", label: "Reviewer created", sentence: (c: Ctx) => `Created the ${c.target} reviewer for ${str(c.data.owner)}` },
  "reviewer.deleted": { category: "settings", label: "Reviewer deleted", sentence: (c: Ctx) => `Deleted the ${c.target} reviewer of ${str(c.data.owner)} and its versions` },
  "reviewer.version_created": { category: "settings", label: "Reviewer version saved", sentence: (c: Ctx) => `Saved version ${str(c.data.version)} of the ${c.target} reviewer` },
  "reviewer.promoted": { category: "settings", label: "Reviewer version promoted", sentence: (c: Ctx) => `Made ${str(c.data.version)} the version of the ${c.target} reviewer that real reviews use` },
  "eval_set.deleted": { category: "settings", label: "Eval set deleted", sentence: (c: Ctx) => `Deleted the eval set ${c.target} and its results` },
  "slack.channel_mapped": {
    category: "settings",
    label: "Slack channel mapped",
    sentence: (c: Ctx) => `Mapped the Slack channel #${c.target} to the workspace ${str(c.data.workspace)}`,
  },
  "tracker.project_mapped": {
    category: "settings",
    label: "Issue tracker project mapped",
    sentence: (c: Ctx) => `Mapped the ${str(c.data.tracker) === "linear" ? "Linear team" : "Jira project"} ${c.target} to the workspace ${str(c.data.workspace)}`,
  },
  "tracker.project_unmapped": {
    category: "settings",
    label: "Issue tracker project unmapped",
    sentence: (c: Ctx) => `Stopped starting work from the ${str(c.data.tracker) === "linear" ? "Linear team" : "Jira project"} ${c.target}`,
  },
  "slack.channel_unmapped": { category: "settings", label: "Slack channel unmapped", sentence: (c: Ctx) => `Stopped starting sessions from the Slack channel #${c.target}` },
  "cli.signed_in": { category: "access", label: "CLI signed in", sentence: (c: Ctx) => `Signed in the CLI ${c.target}` },
  "cli.token_revoked": { category: "access", label: "CLI sign-in revoked", sentence: (c: Ctx) => `Signed out the CLI ${c.target}` },
  "service_account.created": { category: "access", label: "Service account created", sentence: (c: Ctx) => `Created the service account ${c.target}` },
  "service_account.changed": { category: "access", label: "Service account changed", sentence: (c: Ctx) => `Changed the service account ${c.target}` },
  "service_account.disabled": {
    category: "access",
    label: "Service account disabled",
    sentence: (c: Ctx) => `Disabled the service account ${c.target}${c.data.reason === "owner_team_deleted" ? ` because its owner team ${str(c.data.team)} was deleted` : ""}`,
  },
  "service_account.enabled": { category: "access", label: "Service account enabled", sentence: (c: Ctx) => `Enabled the service account ${c.target}` },
  "service_account.deleted": { category: "access", label: "Service account deleted", sentence: (c: Ctx) => `Deleted the service account ${c.target}` },
  "service_account.token_created": { category: "access", label: "Service account token created", sentence: (c: Ctx) => `Created the token ${c.target} for the service account ${str(c.data.account)}` },
  "service_account.token_rotated": {
    category: "access",
    label: "Service account token rotated",
    sentence: (c: Ctx) => `Rotated the token ${c.target} of the service account ${str(c.data.account)}`,
  },
  "service_account.token_revoked": { category: "access", label: "Service account token revoked", sentence: (c: Ctx) => `Revoked the token ${c.target} of the service account ${str(c.data.account)}` },
  "workspace.auto_review_changed": { category: "settings", label: "Automatic reviews changed", sentence: (c: Ctx) => `Changed which pull requests are reviewed automatically in ${c.target}` },
  "workspace.ci_changed": { category: "settings", label: "CI settings changed", sentence: (c: Ctx) => `Changed how runs wait for CI in ${c.target}` },
  "workspace.checkout_changed": { category: "settings", label: "Checkout settings changed", sentence: (c: Ctx) => `Changed which directories and submodules runs check out in ${c.target}` },
  "workspace.repositories_changed": { category: "settings", label: "Repository settings changed", sentence: (c: Ctx) => `Changed which other repositories plans may change, or the fork runs push to, in ${c.target}` },
  "workspace.ready_changed": { category: "settings", label: "Ready for review settings changed", sentence: (c: Ctx) => `Changed when agent pull requests are marked ready for review in ${c.target}` },
  "workspace.review_cap_changed": {
    category: "settings",
    label: "Review cap changed",
    sentence: (c: Ctx) => `Set the cap on open agent pull requests in ${c.target} to ${change(c, "Open agent pull requests awaiting review")?.after?.toLowerCase() ?? "?"}`,
  },
  "workspace.issue_starters_changed": { category: "settings", label: "Who can start work from GitHub changed", sentence: (c: Ctx) => `Changed who can start work from GitHub issues in ${c.target}` },
  "workspace.restack_changed": { category: "settings", label: "Restacking settings changed", sentence: (c: Ctx) => `Changed how stacked pull requests are restacked in ${c.target}` },
  "workspace.commits_changed": { category: "settings", label: "Commit settings changed", sentence: (c: Ctx) => `Changed who agent commits come from in ${c.target}` },
  "workspace.signing_key_created": {
    category: "settings",
    label: "Commit signing key created",
    sentence: (c: Ctx) => `${c.data.replaced ? "Replaced" : "Created"} the commit signing key of ${c.target} (${str(c.data.fingerprint)})`,
  },
  "workspace.signing_key_removed": { category: "settings", label: "Commit signing key removed", sentence: (c: Ctx) => `Removed the commit signing key of ${c.target} (${str(c.data.fingerprint)})` },
  "workspace.review_changed": { category: "settings", label: "Review settings changed", sentence: (c: Ctx) => `Changed the AI review settings for ${c.target}` },
  "workspace.test_map_uploaded": {
    category: "settings",
    label: "Test coverage map uploaded",
    sentence: (c: Ctx) => `Uploaded a test coverage map for ${c.target} at ${str(c.data.commit).slice(0, 7)}`,
  },
  "workspace.team_changed": {
    category: "settings",
    label: "Workspace moved to a team",
    sentence: (c: Ctx) => `Moved ${c.target} to ${change(c, "Team")?.after ?? "no team"}`,
  },
  "workspace.guest_added": {
    category: "settings",
    label: "Guest team added",
    sentence: (c: Ctx) => `Added ${str(c.data.team)} to ${c.target} as a guest team (${str(c.data.level)})`,
  },
  "workspace.guest_changed": { category: "settings", label: "Guest team changed", sentence: (c: Ctx) => `Changed what guest team ${str(c.data.team)} may do in ${c.target}` },
  "workspace.guest_removed": { category: "settings", label: "Guest team removed", sentence: (c: Ctx) => `Removed guest team ${str(c.data.team)} from ${c.target}` },

  // Plans and hand-offs
  "plan.review_requested": {
    category: "plans",
    label: "Review requested",
    sentence: (c: Ctx) => `Asked ${str(c.data.reviewers)} to review version ${str(c.data.version)} of ${c.target}`,
  },
  "plan.approved": { category: "plans", label: "Plan approved", sentence: (c: Ctx) => `Approved version ${str(c.data.version)} of ${c.target}` },
  "plan.changes_requested": { category: "plans", label: "Changes requested", sentence: (c: Ctx) => `Requested changes to version ${str(c.data.version)} of ${c.target}` },
  "plan.handoff_override": {
    category: "plans",
    label: "Handed off without approval",
    sentence: (c: Ctx) => `Handed off version ${str(c.data.version)} of ${c.target} without approval: ${str(c.data.reason)}`,
  },
  "plan.handed_off": {
    category: "plans",
    label: "Handed off to agent",
    sentence: (c: Ctx) => `Handed off version ${str(c.data.version)} of ${c.target} to an agent${c.data.shortPath ? " on the short path for small changes" : ""}`,
  },

  // Runs
  "run.review_started": { category: "runs", label: "AI review started", sentence: (c: Ctx) => `Started an AI review of pull request #${str(c.data.prNumber)}` },
  "eval.started": {
    category: "runs",
    label: "Reviewer eval started",
    sentence: (c: Ctx) => `Started an eval of the ${c.target} reviewer on ${plural(c.data.pullRequests, "pull request", "pull requests")} with ${str(c.data.model)}`,
  },
  "run.blueprint_started": {
    category: "runs",
    label: "Repo blueprint started",
    sentence: (c: Ctx) => `Started the repository blueprint ${str(c.data.blueprint)} in ${c.target}`,
  },
  "run.flaky_fix_started": {
    category: "runs",
    label: "Flaky-test fixer started",
    sentence: (c: Ctx) => `Started the flaky-test fixer for ${c.target}`,
  },
  "issue.start_refused": {
    category: "runs",
    label: "Request from an issue refused",
    sentence: (c: Ctx) => `Did not start \`${str(c.data.command)}\` for ${c.target}: ${str(c.data.reason)}`,
  },
  "run.readiness_fix_started": {
    category: "runs",
    label: "Readiness fix started",
    sentence: (c: Ctx) => `Started a readiness fix (${str(c.data.fix)}) in ${c.target}`,
  },
  "run.investigation_started": {
    category: "runs",
    label: "Deploy investigation started",
    sentence: (c: Ctx) => `Asked an agent to investigate the ${str(c.data.status) === "rolled_back" ? "rolled back" : "failed"} deploy of ${c.target}`,
  },
  "run.feedback_requested": {
    category: "runs",
    label: "Review feedback handed to the agent",
    sentence: (c: Ctx) => `Asked the agent to address review feedback on ${c.target}`,
  },
  "run.feedback_refused": {
    category: "runs",
    label: "Review feedback request ignored",
    sentence: (c: Ctx) => `Ignored a request to address review feedback on ${c.target}: ${str(c.data.reason)}`,
  },
  "run.feedback_limit": {
    category: "runs",
    label: "Review feedback limit reached",
    sentence: (c: Ctx) => `Did not address review feedback on ${c.target} again: ${str(c.data.reason)}`,
  },
  "run.review_cap_override": {
    category: "runs",
    label: "Started over the review cap",
    sentence: (c: Ctx) => `Started ${c.target} although its workspace was at its cap on open agent pull requests: ${str(c.data.reason)}`,
  },
  "run.cancelled": { category: "runs", label: "Run cancelled", sentence: (c: Ctx) => `Cancelled ${c.target}` },
  "run.branches_cleaned": {
    category: "runs",
    label: "Abandoned branches removed",
    sentence: (c: Ctx) => {
      const closed = Array.isArray(c.data.closed) ? c.data.closed.length : 0;
      const deleted = Array.isArray(c.data.deleted) ? c.data.deleted.length : 0;
      const did = [closed ? `closed ${plural(closed, "draft", "drafts")}` : "", deleted ? `deleted ${plural(deleted, "branch", "branches")}` : ""].filter(Boolean).join(" and ");
      return `${did ? did.charAt(0).toUpperCase() + did.slice(1) : "Cleaned up"} of ${c.target} in ${str(c.data.repo)}, which ended without a merge`;
    },
  },
  "pull_request.marked_ready": {
    category: "runs",
    label: "Pull request marked ready for review",
    sentence: (c: Ctx) => `Marked ${c.target} ready for review${c.data.automatic ? ": CI passed and Gustwork's review had no blocking findings" : ""}`,
  },
  "run.taken_over": { category: "runs", label: "Run taken over", sentence: (c: Ctx) => `Took over ${c.target} from the agent` },
  "run.handed_back": {
    category: "runs",
    label: "Run handed back",
    sentence: (c: Ctx) => `Handed ${c.target} back to the agent${c.data.onBehalfOf ? `, ending ${str(c.data.onBehalfOf)}'s take-over` : ""}`,
  },
  "run.sandbox_opened": {
    category: "runs",
    label: "Sandbox opened",
    sentence: (c: Ctx) => `Opened ${c.data.via === "ssh" ? "an SSH session" : "a terminal"} in the sandbox of ${c.target}`,
  },

  // Answers and stack choices that grant something (gustwork#217): plain questions stay on the session.
  "run.tool_calls_approved": {
    category: "runs",
    label: "Tool calls approved",
    sentence: (c: Ctx) => `Approved ${toolCallWords(c.data.calls)} for ${c.target}`,
  },
  "run.tool_calls_denied": {
    category: "runs",
    label: "Tool calls denied",
    sentence: (c: Ctx) => `Denied ${toolCallWords(c.data.calls)} for ${c.target}`,
  },
  "run.continued": { category: "runs", label: "Run continued with an answer", sentence: (c: Ctx) => `Answered the agent's question and continued ${c.target}` },
  "run.retried": {
    category: "runs",
    label: "Stack step retried",
    sentence: (c: Ctx) => `Retried step ${str(c.data.position)} of ${c.target}${c.data.restack ? ", restacking it onto the merged changes first" : ""}`,
  },
  "stack.after_close_chosen": {
    category: "runs",
    label: "Choice after a closed pull request",
    sentence: (c: Ctx) => `Chose to ${AFTER_CLOSE_WORDS[str(c.data.choice)] ?? str(c.data.choice)} after step ${str(c.data.position)} of ${c.target} was closed without merging`,
  },

  // Budgets
  "budget.created": {
    category: "budgets",
    label: "Budget created",
    sentence: (c: Ctx) => `Set a ${str(c.data.amount)} monthly budget for ${c.target} that ${c.data.blocks ? "blocks new work" : "only alerts"} when reached`,
  },
  "budget.deleted": { category: "budgets", label: "Budget removed", sentence: (c: Ctx) => `Removed the monthly budget for ${c.target}` },
  "organization.run_budget_changed": {
    category: "budgets",
    label: "Cap per run changed",
    sentence: (c: Ctx) => (c.data.usd == null ? `Removed ${c.target}'s dollar cap per run` : `Set ${c.target}'s cap per run to ${str(c.data.amount)}`),
  },
  "budget.changed": { category: "budgets", label: "Budget changed", sentence: (c: Ctx) => `Changed the budget for ${c.target}` },
  "chargeback.month_closed": { category: "budgets", label: "Month closed", sentence: (c: Ctx) => `Closed ${str(c.data.month)}, freezing who its runs are charged to` },
  "chargeback.month_reopened": { category: "budgets", label: "Month reopened", sentence: (c: Ctx) => `Reopened ${str(c.data.month)}: its chargeback follows teams and cost centres as they are set up now` },
  "team.access_changed": {
    category: "access",
    label: "Team access changed",
    sentence: (c: Ctx) => `Changed which models, environments and tools ${c.target} may use`,
  },
  "team.defaults_changed": {
    category: "settings",
    label: "Team defaults changed",
    sentence: (c: Ctx) => `Changed the model, environment, hand-off or reviewers ${c.target}'s workspaces start from`,
  },
  "budget.blocked": { category: "budgets", label: "Blocked by budget", sentence: (c: Ctx) => `Blocked a run: ${c.target} reached its budget` },

  // Access and exports
  "access.denied": {
    category: "access",
    label: "Access denied",
    sentence: (c: Ctx) => `Tried to ${verb(str(c.data.permission))} and was refused`,
  },
  "people.exported": { category: "access", label: "People exported", sentence: (c: Ctx) => `Exported ${plural(c.data.count, "person", "people")} as CSV` },
  "usage.exported": {
    category: "access",
    label: "Usage exported",
    sentence: (c: Ctx) => `Exported ${scopeWords(c.data.scope)} usage by ${str(c.data.group)} for ${str(c.data.month)} as CSV`,
  },
  "chargeback.exported": {
    category: "access",
    label: "Chargeback exported",
    sentence: (c: Ctx) => `Exported ${scopeWords(c.data.scope)} chargeback for ${str(c.data.month)} as ${str(c.data.format) === "json" ? "JSON" : "CSV"}`,
  },
  "insights.exported": {
    category: "access",
    label: "Insights exported",
    sentence: (c: Ctx) => `Exported Insights (${str(c.data.what)}) for ${str(c.data.period)} as ${str(c.data.format) === "json" ? "JSON" : "CSV"}`,
  },
  "audit.exported": {
    category: "access",
    label: "Audit log exported",
    sentence: (c: Ctx) => `Exported ${plural(c.data.count, "audit event", "audit events")} as ${str(c.data.format) === "jsonl" ? "JSON Lines" : "CSV"}`,
  },
  "audit.purged": {
    category: "access",
    label: "Old events deleted",
    sentence: (c: Ctx) => `Deleted ${plural(c.data.count, "audit event", "audit events")} older than ${str(c.data.retentionDays)} days`,
  },

  // Audit streaming and data retention (HALL-68, docs/audit-log.md, docs/data.md)
  "audit_stream.created": { category: "access", label: "Audit stream added", sentence: (c: Ctx) => `Started streaming the audit log to ${c.target} (${str(c.data.kind)})` },
  "audit_stream.changed": { category: "access", label: "Audit stream changed", sentence: (c: Ctx) => `Changed the audit stream ${c.target}` },
  "audit_stream.deleted": { category: "access", label: "Audit stream removed", sentence: (c: Ctx) => `Stopped streaming the audit log to ${c.target} and removed it` },
  "audit_stream.tested": {
    category: "access",
    label: "Audit stream tested",
    sentence: (c: Ctx) => `Sent a test event to the audit stream ${c.target}${c.data.ok ? "" : `; it failed: ${str(c.data.error)}`}`,
  },
  "audit_stream.redelivered": {
    category: "access",
    label: "Failed deliveries retried",
    sentence: (c: Ctx) => `${c.data.discard ? "Discarded" : "Retried"} ${plural(c.data.count, "failed delivery", "failed deliveries")} to the audit stream ${c.target}`,
  },
  "retention.changed": {
    category: "settings",
    label: "Retention changed",
    sentence: (c: Ctx) => `Changed how long Gustwork keeps ${c.changes.map((x) => x.field.toLowerCase()).join(", ") || "data"}`,
  },
  "data.settings_changed": { category: "settings", label: "Data settings changed", sentence: (c: Ctx) => `Changed ${c.changes.map((x) => x.field.toLowerCase()).join(", ") || "the data settings"}` },
  "data.purged": {
    category: "settings",
    label: "Old data deleted",
    sentence: (c: Ctx) => {
      const list = (o: unknown) => Object.entries((o ?? {}) as Record<string, unknown>).map(([k, v]) => `${n(v)} ${k}`).join(", ");
      const held = list(c.data.skipped);
      return `Deleted data past its retention: ${list(c.data.deleted) || "nothing"}${held ? `. Kept under legal hold: ${held}` : ""}`;
    },
  },
  // Retention per unit and workspace, deleting one session and legal holds (gustwork#223, docs/data.md)
  "unit.retention_changed": { category: "settings", label: "Business unit retention changed", sentence: (c: Ctx) => `Changed how long Gustwork keeps ${c.changes.map((x) => x.field.toLowerCase()).join(", ") || "data"} in ${c.target}` },
  "workspace.retention_changed": {
    category: "settings",
    label: "Workspace retention changed",
    sentence: (c: Ctx) => `Changed how long Gustwork keeps ${c.changes.map((x) => x.field.toLowerCase()).join(", ") || "data"} in the workspace ${c.target}`,
  },
  "session.deleted": {
    category: "plans",
    label: "Session deleted",
    sentence: (c: Ctx) =>
      `Deleted the session ${c.target} in ${str(c.data.workspace)}, with ${plural(c.data.messages, "message", "messages")}, ${plural(c.data.plans, "plan", "plans")} and ${plural(c.data.runs, "run", "runs")}`,
  },
  "legal_hold.placed": {
    category: "access",
    label: "Legal hold placed",
    sentence: (c: Ctx) => `Placed a legal hold on ${holdTarget(c)}: ${str(c.data.reason)}`,
  },
  "legal_hold.released": { category: "access", label: "Legal hold released", sentence: (c: Ctx) => `Released the legal hold on ${holdTarget(c)}` },
  "person.data_exported": { category: "people", label: "Personal data exported", sentence: (c: Ctx) => `Exported ${c.target}'s personal data` },
  "person.data_erased": {
    category: "people",
    label: "Personal data erased",
    sentence: (c: Ctx) => `Erased the personal data of a former member, now shown as ${c.target}`,
  },

  // Hosted: support access and leaving (HALL-54, docs/hosted.md section 6)
  "support.opened": {
    category: "access",
    label: "Support access opened",
    sentence: (c: Ctx) => `Opened ${str(c.data.access) === "write" ? "read and write" : "read-only"} support access until ${str(c.data.expiresAt)} for case ${str(c.data.caseRef)}`,
  },
  "support.viewed": { category: "access", label: "Viewed by support", sentence: (c: Ctx) => `Looked at ${str(c.data.what)} under support access for case ${str(c.data.caseRef)}` },
  "support.ended": { category: "access", label: "Support access ended", sentence: (c: Ctx) => `Ended support access for case ${str(c.data.caseRef)}` },
  "organization.exported": { category: "access", label: "Organization exported", sentence: (c: Ctx) => `Exported ${c.target}: plans, sessions and the audit log` },
  "organization.deletion_requested": {
    category: "settings",
    label: "Deletion requested",
    sentence: (c: Ctx) => `Asked to delete ${c.target}; it will be deleted on ${str(c.data.purgeAfter)}`,
  },
  "organization.deletion_cancelled": { category: "settings", label: "Deletion cancelled", sentence: (c: Ctx) => `Cancelled the deletion of ${c.target}` },
  "organization.suspended": { category: "settings", label: "Organization suspended", sentence: (c: Ctx) => `Suspended ${c.target}${c.data.reason ? `: ${str(c.data.reason)}` : ""}` },
  "organization.resumed": { category: "settings", label: "Organization resumed", sentence: (c: Ctx) => `Resumed ${c.target}` },
  // HALL-60: an operator changed the organization's plan or a limit override.
  "organization.plan_changed": {
    category: "settings",
    label: "Plan or limits changed",
    sentence: (c: Ctx) => `Changed the plan and limits of ${c.target}: ${c.changes.map((x) => `${x.field} ${x.before ?? "—"} → ${x.after ?? "—"}`).join(", ")}`,
  },
} as const satisfies Record<string, { category: AuditCategory; label: string; sentence: (c: Ctx) => string }>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;
export const isAuditAction = (a: string): a is AuditAction => Object.hasOwn(AUDIT_ACTIONS, a);
export const auditActionLabel = (a: string) => (isAuditAction(a) ? AUDIT_ACTIONS[a].label : a);

function verb(permission: string) {
  const label = permissionLabel(permission as AnyPermission);
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/** What callers pass in. */
export interface AuditInput {
  action: AuditAction;
  target?: AuditTarget | null;
  changes?: readonly AuditChange[];
  /** Extra facts for the detail page and the export. Secrets are stripped. */
  data?: Data;
}

/** A row ready to insert into `audit_events` (minus the generated id and time). */
export interface AuditRecord {
  organizationId: string;
  action: AuditAction;
  category: AuditCategory;
  summary: string;
  actorId: string | null;
  actorName: string;
  actorKind: AuditActor["kind"];
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  changes: AuditChange[];
  data: Data;
  source: AuditSource;
  ip: string | null;
}

export function auditEvent(
  input: AuditInput,
  ctx: { organizationId: string; actor: AuditActor; source?: AuditSource; ip?: string | null },
): AuditRecord {
  const def = AUDIT_ACTIONS[input.action];
  const changes = (input.changes ?? []).map((c) => scrubSecrets(c) as AuditChange);
  const data = scrubSecrets(input.data ?? {}) as Data;
  const target = input.target ?? null;
  return {
    organizationId: ctx.organizationId,
    action: input.action,
    category: def.category,
    summary: def.sentence({ target: target?.name ?? "", changes, data }),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    actorKind: ctx.actor.kind,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    targetName: target?.name ?? null,
    changes,
    data,
    source: ctx.source ?? (ctx.actor.kind === "system" ? "system" : "web"),
    ip: ctx.ip ?? null,
  };
}

/** "sk-ant-…" → "a1b2": the only part of a key the audit log ever keeps. */
export const keyLast4 = (secret: string) => (secret.length >= 12 ? secret.slice(-4) : "");

const SECRET_KEY = /(api[\s_-]?key|secret|token|password|passwd|authorization|private[\s_-]?key|credential)(?!.*last4)/i;
const SECRET_VALUE = [
  /\bsk-[A-Za-z0-9_-]{16,}/, // OpenAI, Anthropic
  /\bgh[pousr]_(?:[A-Za-z0-9._-]{36,}|[A-Za-z0-9]{20,})/, // GitHub tokens, the signed ones of a GitHub App included (`ghs_<app id>_<JWT>`)
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
];
export const REDACTED = "[redacted]";
export const looksLikeSecret = (s: string) => SECRET_VALUE.some((r) => r.test(s));

/**
 * Last line of defence: replaces values under secret-sounding keys, and
 * strings that look like credentials, with "[redacted]". Callers should never
 * pass secrets in the first place; this catches mistakes.
 */
export function scrubSecrets(value: unknown, key = ""): unknown {
  if (key && SECRET_KEY.test(key) && value !== null && value !== undefined && value !== "") return REDACTED;
  if (typeof value === "string") return looksLikeSecret(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => scrubSecrets(v));
  if (value && typeof value === "object") {
    // An AuditChange carries its key in `field`: { field: "API key", before, after }.
    const field = typeof (value as { field?: unknown }).field === "string" ? (value as { field: string }).field : "";
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, field && (k === "before" || k === "after") ? scrubSecrets(v, field) : scrubSecrets(v, k)]),
    );
  }
  return value;
}

/** Before/after rows for the fields that differ. */
export function diffFields(before: Record<string, string | null>, after: Record<string, string | null>): AuditChange[] {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return fields.filter((f) => (before[f] ?? null) !== (after[f] ?? null)).map((f) => ({ field: f, before: before[f] ?? null, after: after[f] ?? null }));
}

/** Lists as one readable value: "a, b, c", or null when empty. */
export const listValue = (items: readonly string[] | null | undefined) => (items && items.length ? items.join(", ") : null);

// ── Retention ──────────────────────────────────────────────────────────────

export const DEFAULT_AUDIT_RETENTION_DAYS = 365;

/** Retention can be raised but never set below a year (docs/audit-log.md). */
export function auditRetentionDays(raw: string | undefined): number {
  const days = Number(raw);
  if (!raw || !Number.isFinite(days)) return DEFAULT_AUDIT_RETENTION_DAYS;
  return Math.max(DEFAULT_AUDIT_RETENTION_DAYS, Math.floor(days));
}

// ── Export ─────────────────────────────────────────────────────────────────

/** A stored event, as the export sees it. */
export interface StoredAuditEvent extends AuditRecord {
  id: string;
  createdAt: Date;
}

export const AUDIT_EXPORT_COLUMNS = ["time", "event_id", "action", "event", "actor", "actor_id", "actor_kind", "target_type", "target_id", "target", "source", "ip", "changes"] as const;

function exportRow(e: StoredAuditEvent): Record<(typeof AUDIT_EXPORT_COLUMNS)[number], string> {
  return {
    time: e.createdAt.toISOString(),
    event_id: e.id,
    action: e.action,
    event: e.summary,
    actor: e.actorName,
    actor_id: e.actorId ?? "",
    actor_kind: e.actorKind,
    target_type: e.targetType ?? "",
    target_id: e.targetId ?? "",
    target: e.targetName ?? "",
    source: e.source,
    ip: e.ip ?? "",
    changes: e.changes.length ? JSON.stringify(e.changes) : "",
  };
}

/** Quotes a CSV cell, and defuses cells a spreadsheet would run as a formula. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const csvHeader = () => `${AUDIT_EXPORT_COLUMNS.join(",")}\r\n`;
export const csvLine = (e: StoredAuditEvent) => `${AUDIT_EXPORT_COLUMNS.map((c) => csvCell(exportRow(e)[c])).join(",")}\r\n`;

/** An event as JSON, with its time in ISO 8601 UTC: the export's lines and what audit streams send (docs/audit-log.md). */
export const auditJson = (e: StoredAuditEvent) => ({
  id: e.id,
  time: e.createdAt.toISOString(),
  action: e.action,
  category: e.category,
  event: e.summary,
  actor: { id: e.actorId, name: e.actorName, kind: e.actorKind },
  target: e.targetType ? { type: e.targetType, id: e.targetId, name: e.targetName } : null,
  changes: e.changes,
  data: e.data,
  source: e.source,
  ip: e.ip,
});
export type AuditJson = ReturnType<typeof auditJson>;

/** One JSON object per line, with times in ISO 8601 UTC. */
export const jsonLine = (e: StoredAuditEvent) => `${JSON.stringify(auditJson(e))}\n`;
