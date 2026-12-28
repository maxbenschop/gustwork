import "server-only";
import {
  applyScimGroupPatch,
  applyScimUserPatch,
  defaultRoleFor,
  parseScimFilter,
  ScimError,
  scimDisplayName,
  scimEmail,
  scimGroupFromResource,
  scimGroupResource,
  scimList,
  scimPatchOperations,
  scimUserFromResource,
  scimUserResource,
  type ScimComparison,
  type ScimGroup,
  type ScimUser,
} from "@gustwork/core";
import { organizations, scimGroupMembers, scimGroups, scimTokens, seatProblem, users } from "@gustwork/db";
import { and, asc, count, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { auditAs, scimActor } from "./audit";
import { db } from "./db";
import { afterDeprovision, deprovision, dropFormerAccess, type Deprovisioned } from "./deprovision";
import { applyScimGroups, type Provider } from "./identity";
import { lockOwners } from "./owners";

/*
 * SCIM 2.0 provisioning (docs/sign-in.md, "SCIM provisioning"): what /scim/v2 does to the
 * database. Protocol details (filters, PATCH, resource shapes) are pure functions in
 * @gustwork/core (scim.ts). Every change is audited as "<provider> (SCIM)", source SCIM.
 *
 * - Users the token can see: everyone active, and people this provider deactivated (shown with
 *   active: false). People removed by hand, or deleted over SCIM, are gone (404).
 * - A person another provider provisions is read-only here (409).
 * - Creating someone who already has an account (invited, or added before SCIM) links that
 *   account rather than making a second one.
 * - Deactivating or deleting someone deprovisions them (lib/deprovision.ts). The last active owner
 *   can't be deprovisioned over SCIM: owners keep a way back in when the IdP is wrong.
 * - SCIM never sets a role directly. Roles and teams come from group mappings, when the provider's
 *   groups come from SCIM (Admin > People > Sign-in > provider); otherwise new people get the
 *   fallback role for their email domain, never Owner.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type UserRow = typeof users.$inferSelect;

export interface ScimContext {
  provider: Provider;
  tokenId: string;
  base: string;
}

const notFound = (what: string) => new ScimError(404, `${what} not found.`);
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

// ── Tokens ───────────────────────────────────────────────────────────────────

/** Marks the token used, at most once a minute so a sync of thousands doesn't write on every request. */
export async function touchToken(tokenId: string) {
  await db
    .update(scimTokens)
    .set({ lastUsedAt: new Date() })
    .where(and(eq(scimTokens.id, tokenId), or(isNull(scimTokens.lastUsedAt), sql`${scimTokens.lastUsedAt} < now() - interval '1 minute'`)));
}

// ── Users ────────────────────────────────────────────────────────────────────

/** The SCIM view of a Gustwork account. */
function toScim(u: UserRow): ScimUser {
  const [given, ...rest] = u.name.split(" ");
  return {
    userName: u.scimProfile?.userName ?? u.email,
    externalId: u.scimExternalId,
    active: u.status === "active",
    givenName: u.scimProfile ? u.scimProfile.givenName : (given ?? null),
    familyName: u.scimProfile ? u.scimProfile.familyName : rest.join(" ") || null,
    displayName: u.name,
    email: u.email,
  };
}

const resource = (ctx: ScimContext, u: UserRow) => scimUserResource({ id: u.id, user: toScim(u), created: u.createdAt, lastModified: u.removedAt ?? u.lastSignInAt ?? u.createdAt }, ctx.base);

/** Who this token may see: active people, and people this provider deactivated. */
const visible = (ctx: ScimContext) => and(eq(users.organizationId, ctx.provider.organizationId), or(eq(users.status, "active"), eq(users.scimProviderId, ctx.provider.id)));

const userName = sql`lower(coalesce(${users.scimProfile}->>'userName', ${users.email}))`;

function userCondition(c: ScimComparison): SQL {
  const v = c.value.toLowerCase();
  switch (c.attr) {
    case "username":
      return sql`${userName} = ${v}`;
    case "externalid":
      return eq(users.scimExternalId, c.value);
    case "emails.value":
      return sql`lower(${users.email}) = ${v}`;
    case "id":
      return isUuid(c.value) ? eq(users.id, c.value) : sql`false`;
    default:
      throw new ScimError(400, `Users can't be filtered on ${c.attr}.`, "invalidFilter");
  }
}

export async function listUsers(ctx: ScimContext, filter: string | null, page: { startIndex: number; count: number }) {
  const where = and(visible(ctx), ...parseScimFilter(filter).map(userCondition));
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(users).where(where);
  const rows = page.count === 0 ? [] : await db.select().from(users).where(where).orderBy(asc(users.createdAt), asc(users.id)).offset(page.startIndex - 1).limit(page.count);
  return scimList(rows.map((u) => resource(ctx, u)), n, page.startIndex);
}

async function findUser(ctx: ScimContext, id: string, from: Tx | typeof db = db): Promise<UserRow> {
  if (!isUuid(id)) throw notFound("User");
  const [u] = await from.select().from(users).where(and(visible(ctx), eq(users.id, id)));
  if (!u) throw notFound("User");
  return u;
}

export async function getUser(ctx: ScimContext, id: string) {
  return resource(ctx, await findUser(ctx, id));
}

/** Refuses changes to a person another identity provider provisions. */
function assertOurs(ctx: ScimContext, u: UserRow) {
  if (u.scimProviderId && u.scimProviderId !== ctx.provider.id) throw new ScimError(409, `${u.email} is provisioned by another identity provider.`, "uniqueness");
}

const emailOf = (u: ScimUser) => {
  const email = scimEmail(u);
  if (!email) throw new ScimError(400, "Gustwork needs an email address: send one in emails, or a userName that is an email address.", "invalidValue");
  return email;
};

const profileOf = (u: ScimUser) => ({ userName: u.userName, givenName: u.givenName, familyName: u.familyName });

async function emailTaken(tx: Tx, orgId: string, email: string, except: string | null) {
  const [hit] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.organizationId, orgId), sql`lower(${users.email}) = ${email}`, except ? ne(users.id, except) : undefined));
  return Boolean(hit);
}

/** IdPs send requests in parallel, so this holds off other changes to who the owners are until the deactivation commits. */
async function lastOwner(tx: Tx, u: UserRow) {
  const owners = await lockOwners(tx, u.organizationId);
  return owners.length === 1 && owners[0] === u.id;
}

const audit = (tx: Tx, ctx: ScimContext, input: Parameters<typeof auditAs>[2]) => auditAs(ctx.provider.organizationId, scimActor(ctx.provider), input, "scim", tx);
const personTarget = (u: { id: string; name: string }) => ({ type: "person", id: u.id, name: u.name });

/** Deactivate (active false, or DELETE). */
async function deactivate(tx: Tx, ctx: ScimContext, u: UserRow): Promise<Deprovisioned | null> {
  if (u.status !== "active") return null;
  if (await lastOwner(tx, u)) throw new ScimError(400, `${u.email} is the organization's only owner and can't be deactivated over SCIM. Make someone else owner in Gustwork first.`, "mutability");
  const [org] = await tx.select({ deprovisionRuns: organizations.deprovisionRuns }).from(organizations).where(eq(organizations.id, u.organizationId));
  const runs = org?.deprovisionRuns ?? "keep";
  const d = await deprovision(tx, u.id, { runs, by: scimActor(ctx.provider).name, removedBy: null, leaveTeams: true });
  await audit(tx, ctx, {
    action: "scim.user_deprovisioned",
    target: personTarget(u),
    data: { provider: ctx.provider.name, providerId: ctx.provider.id, email: u.email, sessions: d.sessions, cliLogins: d.cliLogins, sandboxAccess: d.sandboxAccess, teams: d.teams, unitAdmins: d.unitAdmins, runs, runsCancelled: d.cancelled.length, takeoversHandedBack: d.handedBack.length },
  });
  return d;
}

async function reactivate(tx: Tx, ctx: ScimContext, u: UserRow) {
  if (u.status === "active") return;
  const seats = await seatProblem(tx);
  if (seats) throw new ScimError(403, seats);
  // Someone removed by hand kept their teams and unit admin flags for a Restore, and `deactivate`
  // skipped them as already removed. The identity provider grants neither by reactivating.
  const former = await dropFormerAccess(tx, u.id);
  await tx.update(users).set({ status: "active", removedAt: null, removedBy: null }).where(eq(users.id, u.id));
  await audit(tx, ctx, {
    action: "scim.user_reactivated",
    target: personTarget(u),
    data: { provider: ctx.provider.name, providerId: ctx.provider.id, email: u.email, ...(former.teams || former.unitAdmins ? { formerTeams: former.teams, formerUnitAdmins: former.unitAdmins } : {}) },
  });
}

/** Writes `next` onto an existing account and links it to this provider. */
async function writeUser(tx: Tx, ctx: ScimContext, u: UserRow, next: ScimUser): Promise<{ row: UserRow; deprovisioned: Deprovisioned | null }> {
  assertOurs(ctx, u);
  // Before this holds the person's row: a role change takes the lock first and the row after it, so the other way round they'd wait for each other.
  if (!next.active) await lockOwners(tx, u.organizationId);
  const email = emailOf(next);
  if (email !== u.email.toLowerCase() && (await emailTaken(tx, u.organizationId, email, u.id))) throw new ScimError(409, `Someone else in this organization already has ${email}.`, "uniqueness");
  const name = scimDisplayName(next);
  const linking = u.scimProviderId !== ctx.provider.id;
  const changed = name !== u.name || email !== u.email.toLowerCase();
  await tx.update(users).set({ name, email, scimProviderId: ctx.provider.id, scimExternalId: next.externalId, scimProfile: profileOf(next) }).where(eq(users.id, u.id));
  if (linking) await audit(tx, ctx, { action: "scim.user_linked", target: personTarget({ id: u.id, name }), data: { provider: ctx.provider.name, providerId: ctx.provider.id, email } });
  else if (changed) {
    await audit(tx, ctx, {
      action: "scim.user_updated",
      target: personTarget({ id: u.id, name }),
      changes: [
        ...(name !== u.name ? [{ field: "Name", before: u.name, after: name }] : []),
        ...(email !== u.email.toLowerCase() ? [{ field: "Email", before: u.email, after: email }] : []),
      ],
      data: { provider: ctx.provider.name, providerId: ctx.provider.id },
    });
  }
  let deprovisioned: Deprovisioned | null = null;
  if (next.active) await reactivate(tx, ctx, u);
  else deprovisioned = await deactivate(tx, ctx, u);
  // Back from deactivation, or newly linked: teams and roles follow this provider's SCIM groups again.
  if (next.active) await applyScimGroups(tx, ctx.provider, [u.id]);
  const [row] = await tx.select().from(users).where(eq(users.id, u.id));
  return { row: row!, deprovisioned };
}

async function commit<T extends { deprovisioned: Deprovisioned | null }>(work: (tx: Tx) => Promise<T>): Promise<T> {
  const result = await db.transaction(work);
  if (result.deprovisioned) await afterDeprovision(result.deprovisioned);
  return result;
}

export async function createUser(ctx: ScimContext, body: unknown) {
  const next = scimUserFromResource(body);
  const email = emailOf(next);
  const orgId = ctx.provider.organizationId;
  const { row } = await commit(async (tx) => {
    // One provisioning of an address at a time, so two parallel POSTs can't both create it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-scim-user:${orgId}:${email}`}))`);
    const [existing] = await tx.select().from(users).where(and(eq(users.organizationId, orgId), sql`lower(${users.email}) = ${email}`));
    if (existing) {
      // Provisioned already and still here: the IdP should update, not create (RFC 7644 3.3).
      if (existing.scimProviderId === ctx.provider.id && existing.status === "active") throw new ScimError(409, `${email} is already provisioned.`, "uniqueness");
      return writeUser(tx, ctx, existing, next);
    }
    if (next.active) {
      const seats = await seatProblem(tx);
      if (seats) throw new ScimError(403, seats);
    }
    const role = defaultRoleFor(email, ctx.provider.domainRoles);
    const [created] = await tx
      .insert(users)
      .values({
        organizationId: orgId,
        name: scimDisplayName(next),
        email,
        role,
        status: next.active ? "active" : "removed",
        removedAt: next.active ? null : new Date(),
        scimProviderId: ctx.provider.id,
        scimExternalId: next.externalId,
        scimProfile: profileOf(next),
      })
      .returning();
    await audit(tx, ctx, { action: "scim.user_created", target: personTarget(created!), data: { provider: ctx.provider.name, providerId: ctx.provider.id, email, role } });
    return { row: created!, deprovisioned: null };
  });
  return resource(ctx, row);
}

export async function replaceUser(ctx: ScimContext, id: string, body: unknown) {
  const next = scimUserFromResource(body);
  const { row } = await commit(async (tx) => writeUser(tx, ctx, await findUser(ctx, id, tx), next));
  return resource(ctx, row);
}

export async function patchUser(ctx: ScimContext, id: string, body: unknown) {
  const ops = scimPatchOperations(body);
  const { row } = await commit(async (tx) => {
    const u = await findUser(ctx, id, tx);
    return writeUser(tx, ctx, u, applyScimUserPatch(toScim(u), ops));
  });
  return resource(ctx, row);
}

/** DELETE: deprovisioned, and forgotten by SCIM (a later GET is a 404). The account stays, removed, so their name stays on their work. */
export async function deleteUser(ctx: ScimContext, id: string) {
  await commit(async (tx) => {
    const u = await findUser(ctx, id, tx);
    assertOurs(ctx, u);
    const deprovisioned = await deactivate(tx, ctx, u);
    await tx.delete(scimGroupMembers).where(eq(scimGroupMembers.userId, u.id));
    await tx.update(users).set({ scimProviderId: null, scimExternalId: null, scimProfile: null }).where(eq(users.id, u.id));
    return { deprovisioned };
  });
}

// ── Groups ───────────────────────────────────────────────────────────────────

type GroupRow = typeof scimGroups.$inferSelect;

async function membersOf(groupIds: string[], from: Tx | typeof db = db) {
  if (!groupIds.length) return new Map<string, string[]>();
  const rows = await from.select({ groupId: scimGroupMembers.groupId, userId: scimGroupMembers.userId }).from(scimGroupMembers).where(inArray(scimGroupMembers.groupId, groupIds));
  const by = new Map<string, string[]>();
  for (const r of rows) by.set(r.groupId, [...(by.get(r.groupId) ?? []), r.userId]);
  return by;
}

async function namesOf(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function groupResources(ctx: ScimContext, rows: GroupRow[], withMembers: boolean) {
  const members = withMembers ? await membersOf(rows.map((g) => g.id)) : new Map<string, string[]>();
  const names = await namesOf([...new Set([...members.values()].flat())]);
  return rows.map((g) => scimGroupResource({ id: g.id, group: { displayName: g.displayName, externalId: g.externalId, members: members.get(g.id) ?? [] }, names, created: g.createdAt, lastModified: g.updatedAt }, ctx.base, { members: withMembers }));
}

function groupCondition(c: ScimComparison): SQL {
  switch (c.attr) {
    case "displayname":
      return sql`lower(${scimGroups.displayName}) = ${c.value.toLowerCase()}`;
    case "externalid":
      return eq(scimGroups.externalId, c.value);
    case "id":
      return isUuid(c.value) ? eq(scimGroups.id, c.value) : sql`false`;
    case "members.value":
      return isUuid(c.value) ? sql`exists (select 1 from ${scimGroupMembers} where ${scimGroupMembers.groupId} = ${scimGroups.id} and ${scimGroupMembers.userId} = ${c.value})` : sql`false`;
    default:
      throw new ScimError(400, `Groups can't be filtered on ${c.attr}.`, "invalidFilter");
  }
}

/** `excludedAttributes=members` (Entra ID asks this way before every sync) leaves members out. */
export const wantsMembers = (params: URLSearchParams) => !/(^|,)\s*members\s*(,|$)/i.test(params.get("excludedAttributes") ?? "");

export async function listGroups(ctx: ScimContext, filter: string | null, page: { startIndex: number; count: number }, withMembers: boolean) {
  const where = and(eq(scimGroups.providerId, ctx.provider.id), ...parseScimFilter(filter).map(groupCondition));
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(scimGroups).where(where);
  const rows = page.count === 0 ? [] : await db.select().from(scimGroups).where(where).orderBy(asc(scimGroups.createdAt), asc(scimGroups.id)).offset(page.startIndex - 1).limit(page.count);
  return scimList(await groupResources(ctx, rows, withMembers), n, page.startIndex);
}

async function findGroup(ctx: ScimContext, id: string, from: Tx | typeof db = db): Promise<GroupRow> {
  if (!isUuid(id)) throw notFound("Group");
  const [g] = await from.select().from(scimGroups).where(and(eq(scimGroups.providerId, ctx.provider.id), eq(scimGroups.id, id)));
  if (!g) throw notFound("Group");
  return g;
}

export async function getGroup(ctx: ScimContext, id: string, withMembers: boolean) {
  return (await groupResources(ctx, [await findGroup(ctx, id)], withMembers))[0]!;
}

/** Members must be people the token can see; ids it doesn't know are skipped. */
async function knownMembers(tx: Tx, ctx: ScimContext, ids: readonly string[]) {
  const wanted = ids.filter(isUuid);
  if (!wanted.length) return [];
  const rows = await tx.select({ id: users.id }).from(users).where(and(visible(ctx), inArray(users.id, wanted)));
  return rows.map((r) => r.id);
}

async function nameTaken(tx: Tx, ctx: ScimContext, displayName: string, except: string | null) {
  const [hit] = await tx
    .select({ id: scimGroups.id })
    .from(scimGroups)
    .where(and(eq(scimGroups.providerId, ctx.provider.id), sql`lower(${scimGroups.displayName}) = ${displayName.toLowerCase()}`, except ? ne(scimGroups.id, except) : undefined));
  return Boolean(hit);
}

/** Writes a group's new state, then applies group mappings to everyone who joined or left it. */
async function writeGroup(tx: Tx, ctx: ScimContext, g: GroupRow | null, next: ScimGroup, before: string[]): Promise<GroupRow> {
  if (await nameTaken(tx, ctx, next.displayName, g?.id ?? null)) throw new ScimError(409, `A group named ${next.displayName} already exists.`, "uniqueness");
  const members = await knownMembers(tx, ctx, next.members);
  const [row] = g
    ? await tx.update(scimGroups).set({ displayName: next.displayName, externalId: next.externalId, updatedAt: new Date() }).where(eq(scimGroups.id, g.id)).returning()
    : await tx.insert(scimGroups).values({ providerId: ctx.provider.id, displayName: next.displayName, externalId: next.externalId }).returning();
  const added = members.filter((m) => !before.includes(m));
  const removed = before.filter((m) => !members.includes(m));
  if (removed.length) await tx.delete(scimGroupMembers).where(and(eq(scimGroupMembers.groupId, row!.id), inArray(scimGroupMembers.userId, removed)));
  if (added.length) await tx.insert(scimGroupMembers).values(added.map((userId) => ({ groupId: row!.id, userId }))).onConflictDoNothing();
  const renamed = g && (g.displayName !== next.displayName || g.externalId !== next.externalId);
  if (!g || renamed || added.length || removed.length) {
    await audit(tx, ctx, {
      action: g ? "scim.group_updated" : "scim.group_created",
      target: { type: "scim_group", id: row!.id, name: next.displayName },
      changes: renamed && g.displayName !== next.displayName ? [{ field: "Name", before: g.displayName, after: next.displayName }] : [],
      data: { provider: ctx.provider.name, providerId: ctx.provider.id, added: added.length, removed: removed.length },
    });
  }
  // A rename changes what the group's mappings match, for every member.
  await applyScimGroups(tx, ctx.provider, renamed ? [...new Set([...members, ...removed])] : [...added, ...removed]);
  return row!;
}

export async function createGroup(ctx: ScimContext, body: unknown) {
  const next = scimGroupFromResource(body);
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-scim-group:${ctx.provider.id}`}))`);
    return writeGroup(tx, ctx, null, next, []);
  });
  return getGroup(ctx, row.id, true);
}

export async function replaceGroup(ctx: ScimContext, id: string, body: unknown) {
  const next = scimGroupFromResource(body);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-scim-group:${ctx.provider.id}`}))`);
    const g = await findGroup(ctx, id, tx);
    return writeGroup(tx, ctx, g, next, (await membersOf([g.id], tx)).get(g.id) ?? []);
  });
  return getGroup(ctx, id, true);
}

/** PATCH answers 204 unless members were asked for (RFC 7644 3.5.2): Okta and Entra ID both accept that. */
export async function patchGroup(ctx: ScimContext, id: string, body: unknown) {
  const ops = scimPatchOperations(body);
  await db.transaction(async (tx) => {
    // Group PATCHes arrive in parallel (Okta pushes one per member change): one at a time per provider.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-scim-group:${ctx.provider.id}`}))`);
    const g = await findGroup(ctx, id, tx);
    const before = (await membersOf([g.id], tx)).get(g.id) ?? [];
    return writeGroup(tx, ctx, g, applyScimGroupPatch({ displayName: g.displayName, externalId: g.externalId, members: before }, ops), before);
  });
}

export async function deleteGroup(ctx: ScimContext, id: string) {
  await db.transaction(async (tx) => {
    const g = await findGroup(ctx, id, tx);
    const before = (await membersOf([g.id], tx)).get(g.id) ?? [];
    await tx.delete(scimGroups).where(eq(scimGroups.id, g.id));
    await audit(tx, ctx, { action: "scim.group_deleted", target: { type: "scim_group", id: g.id, name: g.displayName }, data: { provider: ctx.provider.name, providerId: ctx.provider.id, members: before.length } });
    await applyScimGroups(tx, ctx.provider, before);
  });
}
