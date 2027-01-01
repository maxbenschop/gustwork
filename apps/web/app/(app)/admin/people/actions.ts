"use server";

import {
  canRemoveByHand,
  check,
  checkAssignRole,
  ForbiddenError,
  checkCanInvite,
  checkChangeMember,
  checkDecideJoinRequest,
  checkGrantPermissions,
  checkInvite,
  checkTransferOwnership,
  checkUnitRoleChange,
  describeChanges,
  diffFields,
  isBuiltinRole,
  listValue,
  normalizeDomains,
  normalizePermissions,
  parseEmails,
  permissionLabel,
  resolveRole,
  type BuiltinRole,
  type Permission,
  type Role,
  teamRunLimitProblem,
  parseReviewCap,
  reviewCapLabel,
  UNIT_ADMIN_PERMISSIONS,
} from "@gustwork/core";
import { isSharedMail, revokeAllSessions } from "@gustwork/auth";
import { apiTokens, budgets, businessUnitAdmins, businessUnits, groupMappings, identityProviders, invitations, joinRequests, notifySession, organizations, releaseHeldHandoffs, roles, seatProblem, serviceAccounts, teamMembers, teams, users, workspaces } from "@gustwork/db";
import { and, count, eq, gt, inArray, isNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/access";
import { audit, withAudit } from "@/lib/audit";
import { ACT_AS_COOKIE, actAsAllowed, authorize, authorizeAnywhere, currentUser, customRoles, enforce, enforceIn } from "@/lib/auth";
import { db } from "@/lib/db";
import { orgPolicy } from "@/lib/policy";
import { enqueueRun } from "@/lib/queue";
import { afterDeprovision, deprovision, dropFormerAccess, revokeSandboxAccess } from "@/lib/deprovision";
import { managedTeams, mappedTeamIds } from "@/lib/identity";
import { lockOwners } from "@/lib/owners";
import { emailConfigured, emailInvite, emailInvites, INVITE_TTL_MS, hashToken, invitePath, newInvite, newToken } from "@/lib/invites";
import { revokeCliAccess } from "@/lib/tokens";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { teamOwnershipRules } from "@/lib/ownership";
import { assertRepoUsable, unitInviteRules, unitsOfTeams } from "@/lib/units";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const required = (fd: FormData, k: string) => {
  const v = field(fd, k);
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const PEOPLE = "/admin/people";
const refresh = () => revalidatePath("/", "layout");
type Actor = Awaited<ReturnType<typeof currentUser>>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/*
 * Every change here is written to the audit log in the same transaction
 * (docs/audit-log.md), and refused attempts are recorded by `enforce`.
 */

/** Resolves a role key from a form ("member" or a custom role id). */
async function roleFromKey(key: string): Promise<Role> {
  const custom = await customRoles();
  if (!isBuiltinRole(key) && !custom.some((r) => r.id === key)) throw new Error("unknown role");
  return resolveRole(key, custom);
}

/** Resolves a role key from a form and checks the actor may hand it out. */
async function assignableRole(actor: Actor, key: string) {
  const role = await roleFromKey(key);
  await enforce(actor, checkAssignRole(actor, role), "manage_members");
  return role;
}

async function ownerCount(orgId: string) {
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(users).where(and(eq(users.organizationId, orgId), eq(users.role, "owner"), eq(users.status, "active")));
  return n;
}

/** You can only change people whose current role is within your own permissions. */
async function assertCanChange(actor: Actor, target: { id: string; role: string }, nextRole: string | null) {
  await enforce(actor, checkChangeMember(actor, target, nextRole, await ownerCount(actor.organizationId)), "manage_members");
  if (target.role !== "owner") await enforce(actor, checkAssignRole(actor, resolveRole(target.role, await customRoles())), "manage_members");
}

/**
 * The same, again, inside the transaction that changes or removes `target`: nobody can add or take
 * away an owner until it commits (lib/owners.ts), so what it reads still holds when it writes.
 */
async function assertCanStillChange(tx: Tx, actor: Actor, target: { id: string; name: string; role: string }, nextRole: string | null) {
  const owners = await lockOwners(tx, actor.organizationId);
  if (owners.includes(target.id) !== (target.role === "owner")) throw new UserError(`${target.name}'s role changed just now. Reload the page and try again.`);
  if (target.role !== "owner") return;
  const decision = checkChangeMember(actor, target, nextRole, owners.length);
  if (!decision.allowed) throw new UserError(decision.reason);
}

async function memberOf(orgId: string, userId: string, status: "active" | "removed" | "any" = "active") {
  const [u] = isUuid(userId) ? await db.select().from(users).where(and(eq(users.id, userId), eq(users.organizationId, orgId))) : [];
  if (!u || (status !== "any" && u.status !== status)) throw new Error("person not found");
  return u;
}

/** Team ids from a form, checked to belong to the organization. */
async function teamsFromForm(orgId: string, fd: FormData, key = "teams") {
  const ids = [...new Set(fd.getAll(key).map(String).filter(Boolean))];
  if (ids.some((id) => !isUuid(id))) throw new Error("team not found");
  if (!ids.length) return [];
  const rows = await db.select({ id: teams.id }).from(teams).where(and(eq(teams.organizationId, orgId), inArray(teams.id, ids)));
  if (rows.length !== ids.length) throw new Error("team not found");
  return ids;
}

/** Team names for the audit log, in the order given. */
async function teamNames(ids: readonly string[]) {
  if (!ids.length) return [];
  const rows = await db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, [...ids]));
  return ids.flatMap((id) => rows.filter((r) => r.id === id).map((r) => r.name));
}

/** The permission diff for a role change: one row per permission gained or lost. */
function permissionDiff(before: ReadonlySet<string>, after: ReadonlySet<string>) {
  const gained = [...after].filter((p) => !before.has(p)).map((p) => permissionLabel(p as Permission));
  const lost = [...before].filter((p) => !after.has(p)).map((p) => permissionLabel(p as Permission));
  return [
    ...(gained.length ? [{ field: "Permissions added", before: null, after: listValue(gained) }] : []),
    ...(lost.length ? [{ field: "Permissions removed", before: listValue(lost), after: null }] : []),
  ];
}

// ── Members ────────────────────────────────────────────────────────────────

/** The teams someone is in, with their business unit. */
async function teamsOfPerson(orgId: string, userId: string) {
  return db
    .select({ id: teams.id, name: teams.name, unitId: teams.unitId, lead: teamMembers.lead, managedBy: teamMembers.managedBy })
    .from(teamMembers)
    .innerJoin(teams, eq(teamMembers.teamId, teams.id))
    .where(and(eq(teamMembers.userId, userId), eq(teams.organizationId, orgId)));
}

/**
 * People who manage members by role change anyone's role within their own. A business unit's
 * admin changes the role of someone whose teams are all in their units, from and to a role the
 * organization lets units give, never above their own (gustwork#222). The event names the unit.
 */
export async function changeMemberRole(userId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const target = await memberOf(actor.organizationId, userId);
    const before = resolveRole(target.role, await customRoles());
    if (check(actor, "manage_members").allowed) {
      if (target.roleManagedBy) throw new UserError(`${target.name}'s role comes from a group in your identity provider. Change the group or the mapping in People > Sign-in.`);
      const role = await assignableRole(actor, required(fd, "role"));
      await assertCanChange(actor, target, role.key);
      await saveRole(actor, target, before, role, null);
      return refresh();
    }
    const role = await roleFromKey(required(fd, "role"));
    const theirTeams = await teamsOfPerson(actor.organizationId, target.id);
    await enforce(actor, checkUnitRoleChange(actor, { id: target.id, name: target.name, role: before, teams: theirTeams }, role, await unitInviteRules()), "manage_members");
    // Read-only when an identity provider group sets it, as for everyone else.
    if (target.roleManagedBy) throw new UserError(`${target.name}'s role comes from a group in your identity provider. Ask an organization admin to change the group or the mapping.`);
    await saveRole(actor, target, before, role, await unitsOfTeams(theirTeams.map((t) => t.id)));
    refresh();
  });
}

async function saveRole(actor: Actor, target: { id: string; name: string }, before: Role, role: Role, unit: Awaited<ReturnType<typeof unitsOfTeams>>) {
  const write = async (tx: Tx) => {
    await assertCanStillChange(tx, actor, { ...target, role: before.key }, role.key);
    await tx.update(users).set({ role: role.key }).where(eq(users.id, target.id));
  };
  await withAudit(actor, write, {
    action: "member.role_changed",
    target: { type: "person", id: target.id, name: target.name },
    changes: [{ field: "Role", before: before.name, after: role.name }, ...permissionDiff(before.permissions, role.permissions)],
    ...(unit ? { data: unit } : {}),
  });
}

/** Replaces someone's teams and lead flags ("Manage teams"). */
export async function setMemberTeams(userId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const target = await memberOf(actor.organizationId, userId);
    const teamIds = await teamsFromForm(actor.organizationId, fd);
    const leads = new Set(fd.getAll("leads").map(String));
    const orgTeams = await db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, actor.organizationId));
    const nameOf = new Map(orgTeams.map((t) => [t.id, t.name]));
    const before = orgTeams.length ? await db.select().from(teamMembers).where(and(eq(teamMembers.userId, target.id), inArray(teamMembers.teamId, orgTeams.map((t) => t.id)))) : [];
    const describe = (rows: { teamId: string; lead: boolean }[]) => listValue(rows.map((r) => `${nameOf.get(r.teamId) ?? "?"}${r.lead ? " (lead)" : ""}`).sort());
    // Teams with group mappings follow the identity provider (docs/sign-in.md): nobody joins one or
    // becomes its lead by hand, and the provider's own memberships stay. Others may still be removed.
    const mapped = await managedTeams(actor.organizationId);
    const was = new Map(before.map((m) => [m.teamId, m]));
    for (const [teamId, by] of mapped) {
      const cur = was.get(teamId);
      const wanted = teamIds.includes(teamId);
      const team = { name: nameOf.get(teamId) ?? "That team" };
      if (!cur && wanted) throw managedError(team, by.name);
      if (cur && !wanted && !canRemoveByHand(cur, [by.providerId])) throw managedError(team, by.name);
      if (cur && wanted && cur.lead !== leads.has(teamId)) throw managedError(team, by.name);
    }
    // Memberships that stay keep who manages them.
    const after = teamIds.map((teamId) => ({ teamId, lead: leads.has(teamId), managedBy: was.get(teamId)?.managedBy ?? null }));
    const changes = diffFields({ Teams: describe(before) }, { Teams: describe(after) });
    await withAudit(
      actor,
      async (tx) => {
        if (orgTeams.length) await tx.delete(teamMembers).where(and(eq(teamMembers.userId, target.id), inArray(teamMembers.teamId, orgTeams.map((t) => t.id))));
        if (after.length) await tx.insert(teamMembers).values(after.map((m) => ({ ...m, userId: target.id })));
      },
      () => (changes.length ? { action: "member.teams_changed", target: { type: "person", id: target.id, name: target.name }, changes } : null),
    );
    refresh();
  });
}

/**
 * Removes someone from the organization. They keep their row (marked removed), so their name stays
 * on what they did and they can be restored. Their next request no longer resolves to them.
 * `runs`: "finish" (default) lets their agents finish; "cancel" cancels their queued and running runs.
 * Either way the messages they still had waiting for the agent are taken back: nothing new starts in their name.
 */
export async function removeMember(userId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const target = await memberOf(actor.organizationId, userId);
    await assertCanChange(actor, target, null);
    if (target.id === actor.id) throw new Error("You can't remove yourself. Ask another admin.");
    const cancel = field(fd, "runs") === "cancel";
    const role = resolveRole(target.role, await customRoles());
    const done = await withAudit(
      actor,
      // Signed out everywhere at once, CLI tokens and sandbox access revoked (lib/deprovision.ts).
      async (tx) => {
        await assertCanStillChange(tx, actor, target, null);
        return deprovision(tx, target.id, { runs: cancel ? "cancel" : "keep", by: actor.name, removedBy: actor.id, leaveTeams: false });
      },
      (d) => ({
        action: "member.removed",
        target: { type: "person", id: target.id, name: target.name },
        data: { email: target.email, role: role.name, runs: cancel ? "cancelled" : "left to finish", runsCancelled: d.cancelled.length, takeoversHandedBack: d.handedBack.length, queuedMessagesRemoved: d.dropped.length, sessionsEnded: d.sessions, cliLoginsRevoked: d.cliLogins, sandboxAccessRevoked: d.sandboxAccess },
      }),
    );
    await afterDeprovision(done);
    refresh();
    redirect(`${PEOPLE}?filter=removed`);
  });
}

/**
 * Ends every session someone has, for a stolen laptop or a suspected break-in: browser sessions,
 * CLI tokens, CLI logins waiting to be picked up and connections to sandboxes. Same rules as
 * changing their role.
 */
export async function signOutEverywhere(userId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const target = await memberOf(actor.organizationId, userId);
    await assertCanChange(actor, target, target.role === "owner" ? "owner" : null);
    await withAudit(
      actor,
      async (tx) => ({ sessions: await revokeAllSessions(tx, target.id), cliLogins: await revokeCliAccess(tx, target.id), sandboxAccess: await revokeSandboxAccess(tx, target.id) }),
      (d) => ({ action: "sign_in.signed_out_everywhere", target: { type: "person", id: target.id, name: target.name }, data: d }),
    );
    refresh();
  });
}

/** Signs out one of someone else's CLI sign-ins (the member page). Same rules as signing them out everywhere. */
export async function revokeMemberApiToken(userId: string, tokenId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const target = await memberOf(actor.organizationId, userId, "any");
    await assertCanChange(actor, target, target.role === "owner" ? "owner" : null);
    if (!isUuid(tokenId)) throw new Error("CLI sign-in not found");
    await withAudit(
      actor,
      (tx) =>
        tx
          .update(apiTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, target.id), isNull(apiTokens.revokedAt)))
          .returning({ id: apiTokens.id, name: apiTokens.name }),
      (revoked) => (revoked[0] ? { action: "cli.token_revoked", target: { type: "api_token", id: revoked[0].id, name: revoked[0].name }, data: { person: target.name, personId: target.id } } : null),
    );
    revalidatePath(`${PEOPLE}/members/${target.id}`);
  });
}

/** Brings a removed person back with the role and teams they had. */
export async function restoreMember(userId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const target = await memberOf(actor.organizationId, userId, "removed");
    await assertCanChange(actor, target, target.role);
    // A restore brings back their business unit admin flags too, so it needs what naming a unit's admin needs (gustwork#363).
    const [unitAdmin] = await db.select({ unitId: businessUnitAdmins.unitId }).from(businessUnitAdmins).where(eq(businessUnitAdmins.userId, target.id)).limit(1);
    if (unitAdmin) await enforce(actor, checkGrantPermissions(actor, UNIT_ADMIN_PERMISSIONS), "manage_members");
    const role = resolveRole(target.role, await customRoles());
    const seats = await seatProblem(db);
    if (seats) throw new Error(seats);
    await withAudit(actor, (tx) => tx.update(users).set({ status: "active", removedAt: null, removedBy: null }).where(eq(users.id, target.id)), {
      action: "member.restored",
      target: { type: "person", id: target.id, name: target.name },
      data: { email: target.email, role: role.name },
    });
    refresh();
    redirect(`${PEOPLE}/members/${target.id}`);
  });
}

/** Owner only: makes an admin the owner, and the current owner an admin. Confirmed by typing the org name. */
export async function transferOwnership(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("transfer_ownership");
    const target = await memberOf(actor.organizationId, required(fd, "userId"));
    await enforce(actor, checkTransferOwnership(actor, target), "transfer_ownership");
    const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, actor.organizationId));
    if (field(fd, "confirm") !== org?.name) throw new Error(`Type ${org?.name ?? "the organization name"} to confirm.`);
    await withAudit(
      actor,
      async (tx) => {
        // As they are now: meanwhile someone may have removed the new owner, or changed the old one's role (gustwork#414).
        const owners = await lockOwners(tx, actor.organizationId);
        const [now] = await tx.select({ id: users.id, role: users.role, status: users.status }).from(users).where(eq(users.id, target.id));
        const still = checkTransferOwnership(actor, now!);
        if (!still.allowed) throw new UserError(still.reason);
        if (!owners.includes(actor.id)) throw new UserError("You are no longer an owner, so you can't transfer ownership.");
        // Owners are never managed by a group mapping; the old owner's Admin is set by hand.
        await tx.update(users).set({ role: "owner", roleManagedBy: null }).where(eq(users.id, target.id));
        await tx.update(users).set({ role: "admin", roleManagedBy: null }).where(eq(users.id, actor.id));
      },
      { action: "ownership.transferred", target: { type: "person", id: target.id, name: target.name }, data: { previousOwner: actor.name, previousOwnerId: actor.id } },
    );
    refresh();
    redirect(`${PEOPLE}/members/${target.id}`);
  });
}

// ── Invitations ─────────────────────────────────────────────────────────────

export interface InviteResult {
  /**
   * Links to copy, one per invited address. Relative: the dialog adds the address Gustwork is served
   * from. `emailed`: whether the invitation also went out by email (only when email is set up).
   */
  created: { email: string; path: string; emailed?: boolean }[];
  skipped: { email: string; reason: string }[];
}

/**
 * "Invite people": one invitation per address, each with its own link that expires in seven days.
 * Admins invite with any role they could assign; team leads into their own teams as Member or Viewer.
 * One audit event per invited person; the links themselves are never recorded.
 */
export async function createInvites(fd: FormData): Promise<ActionResult<InviteResult>> {
  return attempt(async () => {
    const actor = await currentUser();
    await enforce(actor, checkCanInvite(actor), "manage_members");
    const role = await roleFromKey(field(fd, "role") || "member");
    const teamIds = await teamsFromForm(actor.organizationId, fd);
    await enforce(actor, checkInvite(actor, role, teamIds, await unitInviteRules()), "manage_members");
    // A team with group mappings takes its members from the identity provider, not from invitations.
    const mapped = await managedTeams(actor.organizationId);
    const followed = teamIds.find((id) => mapped.has(id));
    if (followed) {
      const [t] = await db.select({ name: teams.name }).from(teams).where(eq(teams.id, followed));
      throw managedError({ name: t?.name ?? "That team" }, mapped.get(followed)!.name);
    }
    const parsed = parseEmails(field(fd, "emails"));
    if (!parsed.length) throw new Error("Add at least one email address.");
    if (parsed.length > 200) throw new Error("Invite at most 200 people at a time.");
    const emails = parsed.map((p) => p.email);
    const [members, pending, teamList, unit] = await Promise.all([
      db.select({ email: users.email }).from(users).where(and(eq(users.organizationId, actor.organizationId), eq(users.status, "active"), inArray(users.email, emails))),
      db
        .select({ email: invitations.email })
        .from(invitations)
        .where(and(eq(invitations.organizationId, actor.organizationId), inArray(invitations.email, emails), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date()))),
      teamNames(teamIds),
      unitsOfTeams(teamIds),
    ]);
    const memberSet = new Set(members.map((m) => m.email));
    const pendingSet = new Set(pending.map((m) => m.email));
    const result: InviteResult = { created: [], skipped: [] };
    const rows: (typeof invitations.$inferInsert)[] = [];
    const byEmail: { email: string; path: string }[] = [];
    for (const { email, error } of parsed) {
      if (error) result.skipped.push({ email, reason: error });
      else if (memberSet.has(email)) result.skipped.push({ email, reason: "Already a member" });
      else if (pendingSet.has(email)) result.skipped.push({ email, reason: "Already invited. Resend it from the Invited list." });
      else {
        const { token, mailed } = newInvite();
        rows.push({ organizationId: actor.organizationId, email, role: role.key, teamIds, tokenHash: hashToken(token), invitedBy: actor.id, expiresAt: new Date(Date.now() + INVITE_TTL_MS) });
        result.created.push({ email, path: invitePath(token) });
        byEmail.push({ email, path: invitePath(token, mailed) });
      }
    }
    // Hosted: each invitation will take a seat of the plan once accepted (docs/hosted.md section 4).
    const seats = rows.length ? await seatProblem(db, rows.length) : null;
    if (seats) throw new Error(seats);
    if (rows.length) {
      // One event per person, in the same transaction as the invitations.
      await db.transaction(async (tx) => {
        const created = await tx.insert(invitations).values(rows).returning({ id: invitations.id, email: invitations.email });
        for (const c of created) await audit(actor, { action: "member.invited", target: { type: "invitation", id: c.id, name: c.email }, data: { role: role.name, teams: teamList, ...unit } }, tx);
      });
      if (await emailConfigured()) {
        const [org] = await db.select({ name: organizations.name, baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, actor.organizationId));
        const sent = org ? await emailInvites(org, actor.name, byEmail) : [];
        // Where the email didn't go out, its link is the one to pass on by hand.
        result.created = byEmail.map((mail, i) => (sent[i] ? { ...result.created[i]!, emailed: true } : { ...mail, emailed: false }));
      }
    }
    refresh();
    return result;
  });
}

/** Loads an invitation and checks the actor may manage it: the same rule as sending it. */
async function manageableInvite(actor: Actor, inviteId: string) {
  const [inv] = isUuid(inviteId) ? await db.select().from(invitations).where(and(eq(invitations.id, inviteId), eq(invitations.organizationId, actor.organizationId))) : [];
  if (!inv || inv.acceptedAt) throw new Error("invitation not found");
  await enforce(actor, checkInvite(actor, resolveRole(inv.role, await customRoles()), inv.teamIds, await unitInviteRules()), "manage_members");
  return inv;
}

/** "Resend": a new link and seven more days. The old link stops working. Returns the link to copy, and emails it when email is set up. */
export async function resendInvite(inviteId: string): Promise<ActionResult<{ email: string; path: string; emailed?: boolean }>> {
  return attempt(async () => {
    const actor = await currentUser();
    await enforce(actor, checkCanInvite(actor), "manage_members");
    const inv = await manageableInvite(actor, inviteId);
    const { token, mailed } = newInvite();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await withAudit(
      actor,
      (tx) => tx.update(invitations).set({ tokenHash: hashToken(token), expiresAt, revokedAt: null, invitedBy: actor.id }).where(eq(invitations.id, inv.id)),
      { action: "invite.resent", target: { type: "invitation", id: inv.id, name: inv.email }, data: { expiresAt: expiresAt.toISOString() } },
    );
    refresh();
    if (!(await emailConfigured())) return { email: inv.email, path: invitePath(token) };
    const [org] = await db.select({ name: organizations.name, baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const emailed = org ? await emailInvite(org, actor.name, inv.email, invitePath(token, mailed)) : false;
    return { email: inv.email, path: emailed ? invitePath(token) : invitePath(token, mailed), emailed };
  });
}

export async function revokeInvite(inviteId: string) {
  return attempt(async () => {
    const actor = await currentUser();
    await enforce(actor, checkCanInvite(actor), "manage_members");
    const inv = await manageableInvite(actor, inviteId);
    await withAudit(actor, (tx) => tx.update(invitations).set({ revokedAt: new Date() }).where(eq(invitations.id, inv.id)), {
      action: "invite.revoked",
      target: { type: "invitation", id: inv.id, name: inv.email },
    });
    refresh();
  });
}

/** The shared invite link: on or off, and which email domains join directly. */
export async function setInviteLink(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const enabled = field(fd, "enabled") === "on";
    const domains = normalizeDomains(field(fd, "domains"));
    if (enabled && !domains.length) throw new Error("Add at least one email domain, like acme.com.");
    // Turning the link off always works, also where one of these was saved before they were refused.
    const shared = enabled ? domains.filter(isSharedMail) : [];
    if (shared.length) throw new Error(`${shared.join(" and ")} ${shared.length === 1 ? "is a public email service" : "are public email services"}, so anyone could join. Invite people by email instead.`);
    const [org] = await db
      .select({ token: organizations.inviteLinkToken, enabled: organizations.inviteLinkEnabled, domains: organizations.inviteDomains })
      .from(organizations)
      .where(eq(organizations.id, actor.organizationId));
    const changes = diffFields(
      { "Invite link": org?.enabled ? "On" : "Off", Domains: listValue(org?.domains) },
      { "Invite link": enabled ? "On" : "Off", Domains: listValue(domains) },
    );
    await withAudit(
      actor,
      (tx) => tx.update(organizations).set({ inviteLinkEnabled: enabled, inviteDomains: domains, inviteLinkToken: org?.token ?? newToken() }).where(eq(organizations.id, actor.organizationId)),
      () => (changes.length ? { action: "invite_link.changed", changes } : null),
    );
    refresh();
  });
}

/** "Reset link": the old link stops working at once. */
export async function resetInviteLink() {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    await withAudit(actor, (tx) => tx.update(organizations).set({ inviteLinkToken: newToken() }).where(eq(organizations.id, actor.organizationId)), {
      action: "invite_link.reset",
    });
    refresh();
  });
}

/** Approve or decline someone who asked to join through the invite link. */
export async function decideJoinRequest(requestId: string, approve: boolean) {
  return attempt(async () => {
    const actor = await currentUser();
    await enforce(actor, checkCanInvite(actor), "manage_members");
    const [req] = isUuid(requestId)
      ? await db.select().from(joinRequests).where(and(eq(joinRequests.id, requestId), eq(joinRequests.organizationId, actor.organizationId)))
      : [];
    if (!req || req.status !== "pending") throw new Error("request not found");
    await enforce(actor, checkDecideJoinRequest(actor, req), "manage_members");
    if (approve) await enforce(actor, checkInvite(actor, resolveRole("member"), req.teamId ? [req.teamId] : [], await unitInviteRules()), "manage_members");
    const [team] = await teamNames(req.teamId ? [req.teamId] : []);
    await withAudit(
      actor,
      async (tx) => {
        await tx.update(joinRequests).set({ status: approve ? "approved" : "declined", decidedBy: actor.id, decidedAt: new Date() }).where(eq(joinRequests.id, req.id));
        if (!approve) return null;
        const [existing] = await tx.select().from(users).where(and(eq(users.organizationId, actor.organizationId), eq(users.email, req.email)));
        const seats = existing?.status === "active" ? null : await seatProblem(tx);
        if (seats) throw new Error(seats);
        let userId = existing?.id;
        // A removed person who asks again comes back as a Member: not with the role, teams or unit admin flags they had.
        if (existing?.status === "removed") await dropFormerAccess(tx, existing.id);
        if (existing?.status === "removed") await tx.update(users).set({ status: "active", role: "member", roleManagedBy: null, removedAt: null, removedBy: null }).where(eq(users.id, existing.id));
        userId ??= (await tx.insert(users).values({ organizationId: actor.organizationId, name: req.name, email: req.email, role: "member" }).returning())[0]!.id;
        // A team that has started following an identity provider's groups is joined by signing in instead.
        if (req.teamId && !(await mappedTeamIds(tx, actor.organizationId)).has(req.teamId)) await tx.insert(teamMembers).values({ teamId: req.teamId, userId }).onConflictDoNothing();
        return userId;
      },
      (userId) => ({
        action: approve ? "join_request.approved" : "join_request.declined",
        target: { type: "person", id: userId ?? null, name: req.name },
        data: { email: req.email, ...(team ? { team } : {}) },
      }),
    );
    refresh();
  });
}

// ── Teams ──────────────────────────────────────────────────────────────────

/**
 * A team, once the person is known to manage it: their role manages every team, a business
 * unit's admin the teams of their own unit (docs/business-units.md). Callers start with
 * `authorizeAnywhere("manage_members")`.
 */
async function teamOf(actor: Actor, teamId: string) {
  const [t] = !isUuid(teamId) ? [] : await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId)));
  if (!t) throw new Error("team not found");
  await enforceIn(actor, "manage_members", { unitId: t.unitId });
  return t;
}

const managedError = (team: { name: string }, by: string) =>
  new UserError(`${team.name} is managed by ${by}: membership follows its groups. Change the mapping in People > Sign-in.`);

/** A team with group mappings follows the identity provider; nobody can be added or made lead by hand. */
async function manualTeamOf(actor: Actor, teamId: string) {
  const team = await teamOf(actor, teamId);
  const by = (await managedTeams(actor.organizationId)).get(team.id);
  if (by) throw managedError(team, by.name);
  return team;
}

export async function createTeam(fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    // A business unit's admin creates teams in their own unit only; a team without a unit is the organization's.
    const unitId = field(fd, "unitId");
    const [unit] = unitId && isUuid(unitId) ? await db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.id, unitId)) : [];
    if (unitId && !unit) throw new Error("business unit not found");
    await enforceIn(actor, "manage_members", { unitId: unit?.id ?? null });
    const name = required(fd, "name");
    const [taken] = await db.select({ id: teams.id }).from(teams).where(and(eq(teams.organizationId, actor.organizationId), eq(teams.name, name)));
    if (taken) throw new Error(`Couldn't create ${name}: that name is taken.`);
    await withAudit(
      actor,
      async (tx) => (await tx.insert(teams).values({ organizationId: actor.organizationId, name, unitId: unit?.id ?? null }).returning({ id: teams.id }))[0]!,
      (t) => ({ action: "team.created", target: { type: "team", id: t.id, name }, ...(unit ? { data: { businessUnit: unit.name } } : {}) }),
    );
    refresh();
  });
}

export async function renameTeam(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const team = await teamOf(actor, teamId);
    const name = String(fd.get("name") ?? "").trim();
    if (!name) throw new UserError("Give the team a name.", "name");
    if (name === team.name) return;
    const [taken] = await db.select({ id: teams.id }).from(teams).where(and(eq(teams.organizationId, actor.organizationId), eq(teams.name, name)));
    if (taken && taken.id !== team.id) throw new UserError(`Another team is already called ${name}. Pick another name.`, "name");
    await withAudit(actor, (tx) => tx.update(teams).set({ name }).where(eq(teams.id, team.id)), {
      action: "team.renamed",
      target: { type: "team", id: team.id, name },
      changes: [{ field: "Name", before: team.name, after: name }],
    });
    refresh();
  });
}

/**
 * How many of the team's runs may execute at once (docs/scaling.md). Empty: no limit of its own.
 * Its other runs wait in the queue while other teams' runs start.
 */
export async function setTeamRunLimit(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    await enforceIn(actor, "manage_budgets", { unitId: team.unitId });
    const raw = String(fd.get("concurrentRuns") ?? "").trim();
    const limit = raw === "" ? null : Number(raw);
    if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 10_000)) {
      throw new UserError("Enter a whole number of runs from 1 to 10000, or leave it empty for no limit.", "concurrentRuns");
    }
    if (limit === team.concurrentRuns) return;
    // Runs at once per unit (gustwork#190): under the organization's cap a team needs a limit, at most the cap.
    if (team.unitId) {
      const [unit] = await db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.id, team.unitId));
      const problem = teamRunLimitProblem(await orgPolicy(), unit, limit);
      if (problem) throw new UserError(problem, "concurrentRuns");
    }
    const show = (n: number | null) => (n === null ? "No limit" : String(n));
    await withAudit(actor, (tx) => tx.update(teams).set({ concurrentRuns: limit }).where(eq(teams.id, team.id)), {
      action: "team.run_limit_changed",
      target: { type: "team", id: team.id, name: team.name },
      changes: [{ field: "Runs at once", before: show(team.concurrentRuns), after: show(limit) }],
    });
    refresh();
  });
}

/**
 * How many agent pull requests may wait for review across the team's workspaces (gustwork#214); a stack
 * counts once. Over it, new hand-offs in those workspaces wait. Empty: no cap of the team's own, which
 * starts what was waiting on it (unless a workspace's own cap still holds it).
 */
export async function setTeamReviewCap(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    await enforceIn(actor, "manage_budgets", { unitId: team.unitId });
    let cap: number | null;
    try {
      cap = parseReviewCap(String(fd.get("reviewCap") ?? ""));
    } catch (err) {
      throw new UserError(err instanceof Error ? err.message : String(err), "reviewCap");
    }
    if (cap === team.reviewCap) return;
    await withAudit(actor, (tx) => tx.update(teams).set({ reviewCap: cap }).where(eq(teams.id, team.id)), {
      action: "team.review_cap_changed",
      target: { type: "team", id: team.id, name: team.name },
      changes: [{ field: "Open agent pull requests awaiting review", before: reviewCapLabel(team.reviewCap), after: reviewCapLabel(cap) }],
    });
    for (const { runId, sessionId } of await releaseHeldHandoffs(db)) {
      await enqueueRun(runId);
      if (sessionId) await notifySession(db, sessionId);
    }
    refresh();
  });
}

/** Deleting a team asks where each of its workspaces should go: another team, or no team (admins only). */
export async function deleteTeam(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const team = await teamOf(actor, teamId);
    // Budget floors (gustwork#190): the team's budgets go with it, so one the organization set keeps it from a unit's admin.
    if (!check(actor, "manage_budgets").allowed) {
      const floors = await db.select({ setByOrganization: budgets.setByOrganization }).from(budgets).where(and(eq(budgets.teamId, team.id), eq(budgets.setByOrganization, true)));
      if (floors.some((b) => b.setByOrganization)) throw new ForbiddenError(`Budget floors: the organization set a budget on ${team.name}, so only someone who manages budgets for the whole organization can delete the team.`);
    }
    // Ownership rules (gustwork#218) would lose their team: they are configuration, changed there.
    const rules = await teamOwnershipRules(team.id);
    if (rules.length) throw new UserError(`${team.name} can't be deleted: the ownership ${rules.length === 1 ? "rule" : "rules"} ${rules.join(", ")} ${rules.length === 1 ? "gives" : "give"} it repositories. Remove or change ${rules.length === 1 ? "it" : "them"} in your configuration first.`);
    const owned = await db.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo, submoduleRepos: workspaces.submoduleRepos, pushFork: workspaces.pushFork }).from(workspaces).where(eq(workspaces.teamId, team.id));
    const moves = await Promise.all(
      owned.map(async (w) => {
        const dest = field(fd, `ws:${w.id}`);
        if (dest === team.id) throw new Error("Choose another team for its workspaces.");
        const [teamId] = dest ? await teamsFromForm(actor.organizationId, fd, `ws:${w.id}`) : [null];
        return { id: w.id, name: w.name, teamId: teamId ?? null, repos: [w.repo, ...(w.submoduleRepos ?? []), ...(w.pushFork ? [w.pushFork] : [])] };
      }),
    );
    // Each workspace keeps its repository, its submodules and its fork: the team it goes to must be allowed to use them, as when it is moved by hand (gustwork#186).
    for (const m of moves) for (const repo of m.repos) await assertRepoUsable(repo, m.teamId, `ws:${m.id}`);
    const destIds = [...new Set(moves.flatMap((m) => (m.teamId ? [m.teamId] : [])))];
    const dests = destIds.length ? await db.select({ id: teams.id, name: teams.name, unitId: teams.unitId }).from(teams).where(inArray(teams.id, destIds)) : [];
    // Workspaces go only where the person manages too: a unit's admin can't hand them to another unit, or to nobody.
    for (const d of dests) await enforceIn(actor, "manage_members", { unitId: d.unitId });
    if (moves.some((m) => !m.teamId)) await enforceIn(actor, "manage_members", {});
    const destNames = new Map(dests.map((t) => [t.id, t.name]));
    await withAudit(
      actor,
      async (tx) => {
        for (const m of moves) await tx.update(workspaces).set({ teamId: m.teamId }).where(eq(workspaces.id, m.id));
        // Its service accounts stop working rather than live on with nobody answering for them.
        const disabled = await tx
          .update(serviceAccounts)
          .set({ disabledAt: new Date() })
          .where(and(eq(serviceAccounts.ownerTeamId, team.id), isNull(serviceAccounts.disabledAt)))
          .returning({ id: serviceAccounts.id, name: serviceAccounts.name });
        for (const a of disabled) {
          await audit(actor, { action: "service_account.disabled", target: { type: "service_account", id: a.id, name: a.name }, data: { reason: "owner_team_deleted", team: team.name } }, tx);
        }
        await tx.delete(teams).where(eq(teams.id, team.id));
      },
      {
        action: "team.deleted",
        target: { type: "team", id: team.id, name: team.name },
        ...(moves.length ? { data: { workspacesMoved: moves.map((m) => `${m.name} → ${m.teamId ? (destNames.get(m.teamId) ?? "another team") : "no team"}`) } } : {}),
      },
    );
    refresh();
    redirect(`${PEOPLE}/teams`);
  });
}

export async function addTeamMember(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const team = await manualTeamOf(actor, teamId);
    const user = await memberOf(actor.organizationId, required(fd, "userId"));
    const lead = field(fd, "lead") === "on";
    await withAudit(
      actor,
      (tx) => tx.insert(teamMembers).values({ teamId: team.id, userId: user.id, lead }).onConflictDoNothing().returning({ userId: teamMembers.userId }),
      // Already in the team: nothing changed, nothing to record.
      (added) => (added.length ? { action: "team.member_added", target: { type: "team", id: team.id, name: team.name }, data: { person: user.name, personId: user.id, lead } } : null),
    );
    refresh();
  });
}

export async function setTeamLead(teamId: string, userId: string, lead: boolean) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const team = await manualTeamOf(actor, teamId);
    const user = await memberOf(actor.organizationId, userId);
    await withAudit(
      actor,
      (tx) =>
        tx
          .update(teamMembers)
          .set({ lead })
          .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, user.id), eq(teamMembers.lead, !lead)))
          .returning({ userId: teamMembers.userId }),
      (changed) => (changed.length ? { action: "team.lead_changed", target: { type: "team", id: team.id, name: team.name }, data: { person: user.name, personId: user.id, lead } } : null),
    );
    refresh();
  });
}

/**
 * Removing stays possible in a mapped team for memberships the provider doesn't manage (added by
 * hand before the mapping, say): otherwise they'd last until that person signs in with the
 * provider, which may be never.
 */
export async function removeTeamMember(teamId: string, userId: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const team = await teamOf(actor, teamId);
    const user = await memberOf(actor.organizationId, userId);
    const by = (await managedTeams(actor.organizationId)).get(team.id);
    if (by) {
      const [m] = await db.select({ managedBy: teamMembers.managedBy }).from(teamMembers).where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, user.id)));
      if (m && !canRemoveByHand(m, [by.providerId])) throw managedError(team, by.name);
    }
    await withAudit(
      actor,
      (tx) => tx.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, user.id))).returning({ userId: teamMembers.userId }),
      (removed) => (removed.length ? { action: "team.member_removed", target: { type: "team", id: team.id, name: team.name }, data: { person: user.name, personId: user.id } } : null),
    );
    refresh();
  });
}

/**
 * "Remove from Payments": takes someone out of every team of a business unit, for a contractor who
 * left it (gustwork#222). They stay in the organization with their role; removing them from it is
 * the organization's. Memberships an identity provider group manages can't be removed by hand.
 */
export async function removeFromUnit(unitId: string, userId: string) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_members");
    const [unit] = isUuid(unitId)
      ? await db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(and(eq(businessUnits.id, unitId), eq(businessUnits.organizationId, actor.organizationId)))
      : [];
    if (!unit) throw new Error("business unit not found");
    await enforceIn(actor, "manage_members", { unitId: unit.id });
    const user = await memberOf(actor.organizationId, userId);
    const inUnit = (await teamsOfPerson(actor.organizationId, user.id)).filter((t) => t.unitId === unit.id);
    if (!inUnit.length) throw new UserError(`${user.name} isn't in any team of ${unit.name}.`);
    const mapped = await managedTeams(actor.organizationId);
    for (const t of inUnit) {
      const by = mapped.get(t.id);
      if (by && !canRemoveByHand(t, [by.providerId])) throw managedError(t, by.name);
    }
    const ids = inUnit.map((t) => t.id);
    await withAudit(
      actor,
      (tx) => tx.delete(teamMembers).where(and(eq(teamMembers.userId, user.id), inArray(teamMembers.teamId, ids))).returning({ teamId: teamMembers.teamId }),
      (removed) =>
        removed.length
          ? {
              action: "unit.member_removed",
              target: { type: "unit", id: unit.id, name: unit.name },
              data: { person: user.name, personId: user.id, teams: inUnit.filter((t) => removed.some((r) => r.teamId === t.id)).map((t) => t.name).sort(), businessUnits: [unit.name], unitIds: [unit.id] },
            }
          : null,
    );
    refresh();
  });
}

// ── Custom roles ───────────────────────────────────────────────────────────

function roleInput(fd: FormData) {
  const basedOn = field(fd, "basedOn") || "member";
  if (!isBuiltinRole(basedOn) || basedOn === "owner") throw new Error("Custom roles start from Admin, Member or Viewer.");
  return {
    name: required(fd, "name").slice(0, 60),
    description: field(fd, "description").slice(0, 200),
    basedOn: basedOn as BuiltinRole,
    permissions: normalizePermissions(fd.getAll("permissions").map(String)),
  };
}

async function nameTaken(orgId: string, name: string, exceptId?: string) {
  if (isBuiltinRole(name.toLowerCase())) return true;
  const [row] = await db.select({ id: roles.id }).from(roles).where(and(eq(roles.organizationId, orgId), eq(roles.name, name)));
  return !!row && row.id !== exceptId;
}

export async function createRole(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const input = roleInput(fd);
    await enforce(actor, checkGrantPermissions(actor, input.permissions), "manage_members");
    if (await nameTaken(actor.organizationId, input.name)) throw new Error(`Couldn't save ${input.name}: that name is taken.`);
    const { added, removed } = describeChanges(input.basedOn, input.permissions);
    await withAudit(
      actor,
      async (tx) => (await tx.insert(roles).values({ organizationId: actor.organizationId, ...input }).returning({ id: roles.id }))[0]!,
      (r) => ({
        action: "role.created",
        target: { type: "role", id: r.id, name: input.name },
        data: { basedOn: input.basedOn, permissions: input.permissions.map(permissionLabel), addedToBase: added.map(permissionLabel), removedFromBase: removed.map(permissionLabel) },
      }),
    );
    refresh();
    redirect(`${PEOPLE}/roles`);
  });
}

export async function updateRole(roleId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const [existing] = await db.select().from(roles).where(and(eq(roles.id, roleId), eq(roles.organizationId, actor.organizationId)));
    if (!existing) throw new Error("role not found");
    const input = roleInput(fd);
    // Both what the role grants now and what it would grant must be within the editor's own permissions.
    await enforce(actor, checkGrantPermissions(actor, [...existing.permissions, ...input.permissions]), "manage_members");
    if (await nameTaken(actor.organizationId, input.name, roleId)) throw new Error(`Couldn't save ${input.name}: that name is taken.`);
    await withAudit(actor, (tx) => tx.update(roles).set(input).where(eq(roles.id, roleId)), {
      action: "role.updated",
      // The name it had before; a rename shows up in the changes.
      target: { type: "role", id: roleId, name: existing.name },
      changes: [
        ...diffFields(
          { Name: existing.name, Description: existing.description || null, "Based on": existing.basedOn },
          { Name: input.name, Description: input.description || null, "Based on": input.basedOn },
        ),
        ...permissionDiff(new Set(normalizePermissions(existing.permissions)), new Set(input.permissions)),
      ],
    });
    refresh();
    redirect(`${PEOPLE}/roles`);
  });
}

/** Deleting a role that people hold moves them to a replacement first. */
export async function deleteRole(roleId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const [existing] = await db.select().from(roles).where(and(eq(roles.id, roleId), eq(roles.organizationId, actor.organizationId)));
    if (!existing) throw new Error("role not found");
    await enforce(actor, checkGrantPermissions(actor, existing.permissions), "manage_members");
    const [mapped, providers] = await Promise.all([
      db.select({ role: groupMappings.role }).from(groupMappings).where(and(eq(groupMappings.organizationId, actor.organizationId), eq(groupMappings.role, roleId))).limit(1),
      db.select({ domainRoles: identityProviders.domainRoles }).from(identityProviders).where(eq(identityProviders.organizationId, actor.organizationId)),
    ]);
    if (mapped.some((m) => m.role === roleId) || providers.some((p) => p.domainRoles?.some((d) => d.role === roleId))) {
      throw new UserError(`${existing.name} is used by sign-in (a group mapping or a domain's fallback role). Change that in People > Sign-in first.`);
    }
    const holders = await db.select({ id: users.id }).from(users).where(and(eq(users.organizationId, actor.organizationId), eq(users.role, roleId)));
    if (holders.length) {
      const replacement = field(fd, "replacement");
      if (!replacement || replacement === roleId) throw new Error("Choose a role for the people who hold this one.");
      const next = await assignableRole(actor, replacement);
      await withAudit(
        actor,
        async (tx) => {
          await tx.update(users).set({ role: replacement, roleManagedBy: null }).where(and(eq(users.organizationId, actor.organizationId), eq(users.role, roleId)));
          await tx.delete(roles).where(eq(roles.id, roleId));
        },
        { action: "role.deleted", target: { type: "role", id: roleId, name: existing.name }, data: { moved: holders.length, movedTo: next.name, people: holders.map((h) => h.id) } },
      );
    } else {
      await withAudit(actor, (tx) => tx.delete(roles).where(eq(roles.id, roleId)), { action: "role.deleted", target: { type: "role", id: roleId, name: existing.name } });
    }
    refresh();
    redirect(`${PEOPLE}/roles`);
  });
}

// ── Development: try roles out while signed in ───────────────────────

/** Not a permission check: chooses who you are. Disabled in production (see lib/auth.ts). */
export async function actAs(userId: string) {
  return attempt(async () => {
    if (!actAsAllowed()) throw new Error("Switching people is only available in development.");
    const actor = await currentUser();
    const target = await memberOf(actor.organizationId, userId);
    if (target.id !== actor.id) await audit(actor, { action: "sign_in.act_as", target: { type: "person", id: target.id, name: target.name } });
    (await cookies()).set(ACT_AS_COOKIE, userId, { httpOnly: true, sameSite: "lax", path: "/" });
    refresh();
  });
}
