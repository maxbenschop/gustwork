"use server";

import { assertAllowed, checkAssignRole, isBuiltinRole, isIdpKind, resolveRole } from "@gustwork/core";
import { businessUnits, groupMappings, identityProviders, isHosted, teams, users } from "@gustwork/db";
import { and, eq, max, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { authorize, customRoles, type CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { applyScimGroups, providerOf, resyncProvider } from "@/lib/identity";
import { UserError } from "@/lib/result";

/*
 * Group mappings of the single sign-on providers (docs/sign-in.md). Providers themselves are added,
 * tested and removed under Admin → Security. Owner only ("Manage sign-in"), since a mapping hands
 * out roles, team access and business unit admin flags to everyone in a group.
 */

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const required = (fd: FormData, k: string) => {
  const v = field(fd, k);
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const BASE = "/admin/people/sign-in";
const refresh = () => revalidatePath("/", "layout");

async function providerFor(actor: CurrentUser, providerId: string) {
  const p = await providerOf(actor.organizationId, providerId);
  if (!p) throw new Error("identity provider not found");
  return p;
}

/** A role a mapping may hand out: it exists, isn't Owner, and the actor could assign it by hand. */
async function mappableRole(actor: CurrentUser, key: string) {
  if (key === "owner") throw new Error("Owner can't come from a group. Make owners by hand.");
  const custom = await customRoles();
  if (!isBuiltinRole(key) && !custom.some((r) => r.id === key)) throw new Error("unknown role");
  const role = resolveRole(key, custom);
  assertAllowed(checkAssignRole(actor, role));
  return role;
}

const target = (p: { id: string; name: string }) => ({ type: "identity_provider", id: p.id, name: p.name });

/** How the provider reports groups: its kind, the claim, and the Directory API admin for Google Workspace. */
export async function updateGroupSettings(providerId: string, fd: FormData) {
  const actor = await authorize("manage_sign_in");
  const p = await providerFor(actor, providerId);
  const groupsFrom = required(fd, "groupsFrom");
  if (!isIdpKind(groupsFrom)) throw new Error("Choose Okta, Entra ID, Google Workspace or SCIM provisioning.");
  // The Directory API key is one per install, so hosted organizations can't use it (docs/sign-in.md).
  if (groupsFrom === "google" && isHosted()) throw new UserError("Google Workspace groups aren't available on hosted Gustwork. Use Okta or Entra ID groups.");
  const input = {
    groupsFrom,
    groupsClaim: field(fd, "groupsClaim").slice(0, 100) || "groups",
    directoryAdminEmail: field(fd, "directoryAdminEmail").toLowerCase().slice(0, 300) || null,
  };
  const changes = (
    [
      ["Groups from", p.groupsFrom, input.groupsFrom],
      ["Groups claim", p.groupsClaim, input.groupsClaim],
      ["Directory admin", p.directoryAdminEmail, input.directoryAdminEmail],
    ] as const
  )
    .filter(([, before, after]) => before !== after)
    .map(([f, before, after]) => ({ field: f, before, after }));
  if (!changes.length) return;
  await db.transaction(async (tx) => {
    await tx.update(identityProviders).set(input).where(eq(identityProviders.id, p.id));
    await audit(actor, { action: "sso.groups_settings_changed", target: target(p), changes, data: { providerId: p.id } }, tx);
    // Switched to SCIM: everyone the provider provisions gets the groups it pushed, now rather than at their next sign-in.
    if (input.groupsFrom === "scim" && p.groupsFrom !== "scim") {
      const provisioned = await tx.select({ id: users.id }).from(users).where(and(eq(users.scimProviderId, p.id), eq(users.status, "active")));
      await applyScimGroups(tx, { ...p, ...input }, provisioned.map((u) => u.id));
    }
  });
  refresh();
}

export async function setDomainRole(providerId: string, fd: FormData) {
  const actor = await authorize("manage_sign_in");
  const p = await providerFor(actor, providerId);
  const domain = required(fd, "domain").toLowerCase().replace(/^@/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new Error(`${domain} isn't a domain`);
  const role = await mappableRole(actor, required(fd, "role"));
  const next = [...p.domainRoles.filter((d) => d.domain !== domain), { domain, role: role.key }].sort((a, b) => a.domain.localeCompare(b.domain));
  await db.transaction(async (tx) => {
    await tx.update(identityProviders).set({ domainRoles: next }).where(eq(identityProviders.id, p.id));
    await audit(actor, { action: "sso.domain_role_set", target: target(p), data: { providerId: p.id, domain, role: role.name } }, tx);
  });
  refresh();
}

export async function removeDomainRole(providerId: string, domain: string) {
  const actor = await authorize("manage_sign_in");
  const p = await providerFor(actor, providerId);
  await db.transaction(async (tx) => {
    await tx.update(identityProviders).set({ domainRoles: p.domainRoles.filter((d) => d.domain !== domain) }).where(eq(identityProviders.id, p.id));
    await audit(actor, { action: "sso.domain_role_removed", target: target(p), data: { providerId: p.id, domain } }, tx);
  });
  refresh();
}

/** Target from the form: "team:<id>", "role:<key>" or "unit:<id>" (admin of the unit). */
export async function addGroupMapping(providerId: string, fd: FormData) {
  const actor = await authorize("manage_sign_in");
  const p = await providerFor(actor, providerId);
  const group = required(fd, "group").slice(0, 300);
  const [kind, value] = required(fd, "target").split(/:(.*)/s) as [string, string];
  let row: typeof groupMappings.$inferInsert;
  let label: string;
  if (kind === "team") {
    const [team] = await db.select().from(teams).where(and(eq(teams.id, value), eq(teams.organizationId, actor.organizationId))).catch(() => []);
    if (!team) throw new Error("team not found");
    // One provider per team: two providers would each remove the members the other one adds.
    const [other] = await db
      .select({ name: identityProviders.name })
      .from(groupMappings)
      .innerJoin(identityProviders, eq(groupMappings.providerId, identityProviders.id))
      .where(and(eq(groupMappings.teamId, team.id), ne(groupMappings.providerId, p.id)))
      .catch(() => []);
    if (other) throw new Error(`${team.name} already follows groups in ${other.name}. A team can follow one identity provider.`);
    const lead = field(fd, "lead") === "on" || field(fd, "lead") === "true";
    row = { organizationId: actor.organizationId, providerId: p.id, group, teamId: team.id, lead };
    label = `${team.name}${lead ? " as lead" : ""}`;
  } else if (kind === "role") {
    const role = await mappableRole(actor, value);
    const [{ last } = { last: null }] = await db.select({ last: max(groupMappings.position) }).from(groupMappings).where(eq(groupMappings.providerId, p.id));
    row = { organizationId: actor.organizationId, providerId: p.id, group, role: role.key, position: (last ?? -1) + 1 };
    label = `the ${role.name} role`;
  } else if (kind === "unit") {
    const [unit] = await db.select().from(businessUnits).where(and(eq(businessUnits.id, value), eq(businessUnits.organizationId, actor.organizationId))).catch(() => []);
    if (!unit) throw new Error("business unit not found");
    // One provider per unit, as for teams: two would each remove the admins the other one adds.
    const [other] = await db
      .select({ name: identityProviders.name })
      .from(groupMappings)
      .innerJoin(identityProviders, eq(groupMappings.providerId, identityProviders.id))
      .where(and(eq(groupMappings.unitId, unit.id), ne(groupMappings.providerId, p.id)))
      .catch(() => []);
    if (other) throw new Error(`${unit.name}'s admins already follow groups in ${other.name}. A business unit can follow one identity provider.`);
    row = { organizationId: actor.organizationId, providerId: p.id, group, unitId: unit.id };
    label = `admin of ${unit.name}`;
  } else {
    throw new Error("Choose a team, a role or a business unit.");
  }
  await db.transaction(async (tx) => {
    const [created] = await tx.insert(groupMappings).values(row).returning();
    await audit(actor, { action: "sso.group_mapping_added", target: target(p), data: { providerId: p.id, group, to: label, ruleId: created!.id } }, tx);
    await resyncProvider(tx, p, actor, "mapping added");
  });
  refresh();
  redirect(`${BASE}/${p.id}`);
}

export async function removeGroupMapping(providerId: string, ruleId: string) {
  const actor = await authorize("manage_sign_in");
  const p = await providerFor(actor, providerId);
  const [rule] = await db.select().from(groupMappings).where(and(eq(groupMappings.id, ruleId), eq(groupMappings.providerId, p.id))).catch(() => []);
  if (!rule) throw new Error("mapping not found");
  const to = await ruleLabel(actor, rule);
  await db.transaction(async (tx) => {
    await tx.delete(groupMappings).where(eq(groupMappings.id, rule.id));
    await audit(actor, { action: "sso.group_mapping_removed", target: target(p), data: { providerId: p.id, group: rule.group, to, ruleId: rule.id } }, tx);
    await resyncProvider(tx, p, actor, "mapping removed");
  });
  refresh();
  redirect(`${BASE}/${p.id}`);
}

/** "Payments as lead", "admin of Fintech" or "the Admin role", for the audit log. */
async function ruleLabel(actor: CurrentUser, rule: typeof groupMappings.$inferSelect) {
  if (rule.unitId) {
    const [unit] = await db.select({ name: businessUnits.name }).from(businessUnits).where(and(eq(businessUnits.id, rule.unitId), eq(businessUnits.organizationId, actor.organizationId)));
    return `admin of ${unit?.name ?? "a deleted business unit"}`;
  }
  if (rule.teamId) {
    const [team] = await db.select({ name: teams.name }).from(teams).where(and(eq(teams.id, rule.teamId), eq(teams.organizationId, actor.organizationId)));
    return `${team?.name ?? "a deleted team"}${rule.lead ? " as lead" : ""}`;
  }
  return `the ${resolveRole(rule.role ?? "member", await customRoles()).name} role`;
}
