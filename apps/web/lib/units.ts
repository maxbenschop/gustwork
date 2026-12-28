import "server-only";
import { accessFromForm, check, checkIn, checkRepo, diffFields, RESOURCE_KINDS, unitRoleKeys, unitsFor, type Actor, type AnyPermission, type ResourceKind, type TeamAccessConfig, type UnitInviteRules } from "@gustwork/core";
import { businessUnitAdmins, businessUnits, environments, identityProviders, loadRepoRules, loadTeamAccess, mcpServers, providers, repositoryOwners, teams, users } from "@gustwork/db";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { cache } from "react";
import { adminNames, currentUser, customRoles, explainDenial } from "./auth";
import { orgPolicy } from "./policy";
import { db } from "./db";
import { UserError } from "./result";

/*
 * Business units for pages (docs/business-units.md): which units a person sees and manages. The
 * rules are pure functions in @gustwork/core (units.ts); this file loads what they need. Server
 * actions never rely on what a page showed: they check again with `enforceIn`.
 */

export const unitList = cache(() => db.select().from(businessUnits).orderBy(asc(businessUnits.name)));

/**
 * The units `actor` belongs to: the ones they administer and the ones a team of theirs is part
 * of. What another unit owns is left out of every list they see.
 */
export async function ownUnitIds(actor: Actor): Promise<Set<string>> {
  const rows = actor.teams.length ? await db.select({ unitId: teams.unitId }).from(teams).where(inArray(teams.id, [...actor.teams])) : [];
  return new Set([...(actor.adminOf ?? []), ...rows.flatMap((r) => (r.unitId ? [r.unitId] : []))]);
}

/** Whether a thing owned by `unitId` (null: the organization) is `actor`'s to see: by role, or because the unit is one of theirs. */
const sight = (actor: Actor, permission: AnyPermission, mine: ReadonlySet<string>) => {
  const everything = unitsFor(actor, permission) === null;
  return (unitId: string | null) => !unitId || everything || mine.has(unitId);
};

export interface Ownership {
  /** Every unit the person may see, by name. */
  units: { id: string; name: string }[];
  /** Whether a thing owned by `unitId` (null: the organization) is theirs to see. */
  sees: (unitId: string | null) => boolean;
  /** Why they can't change a thing owned by `unitId`; null when they can. */
  denied: (unitId: string | null) => string | null;
  /** Where they may add a new one: the organization (when `organization` is true) and these units. */
  addTo: { organization: boolean; units: { id: string; name: string }[] };
  /** Why they can't add one anywhere; null when they can somewhere. */
  addDenied: string | null;
  /** "Payments", or "Organization" for null. */
  ownerName: (unitId: string | null) => string;
}

/**
 * For the Models, Environments, Tools and Teams pages: what the signed-in person sees and may
 * change, by owner. People whose role holds `permission` see and change everything; a unit's
 * admins change what their unit owns; everyone else sees the organization's things and their own
 * units', read-only.
 */
export async function ownership(permission: AnyPermission, actor?: Actor): Promise<Ownership> {
  const me = actor ?? (await currentUser());
  const [all, mine, admins] = await Promise.all([unitList(), ownUnitIds(me), adminNames()]);
  const everything = unitsFor(me, permission) === null;
  const units = (everything ? all : all.filter((u) => mine.has(u.id))).map((u) => ({ id: u.id, name: u.name }));
  const denied = (unitId: string | null) => {
    const d = checkIn(me, permission, { unitId });
    return d.allowed ? null : explainDenial(d, admins);
  };
  const addUnits = units.filter((u) => denied(u.id) === null);
  const organization = check(me, permission).allowed;
  return {
    units,
    sees: sight(me, permission, mine),
    denied,
    addTo: { organization, units: addUnits },
    addDenied: organization || addUnits.length ? null : denied(null),
    ownerName: (unitId) => (unitId ? (all.find((u) => u.id === unitId)?.name ?? "A removed unit") : "Organization"),
  };
}

const ACCESS: Record<ResourceKind, { label: string; permission: AnyPermission }> = {
  models: { label: "Models", permission: "manage_models" },
  environments: { label: "Environments", permission: "manage_environments" },
  tools: { label: "Tools", permission: "manage_tools" },
};

/**
 * What a team's Access or a unit's Sharing form asks for, and how that differs from `before`, for the
 * audit log. Only things the person sees are kept: another unit's would do nothing here, and the log
 * would tell them its name (gustwork#419).
 */
export async function accessChange(actor: Actor, before: TeamAccessConfig, fd: FormData) {
  const [models, envs, tools, mine] = await Promise.all([
    db.select({ id: providers.id, name: providers.name, unitId: providers.unitId }).from(providers),
    db.select({ id: environments.id, name: environments.name, unitId: environments.unitId }).from(environments),
    db.select({ id: mcpServers.id, name: mcpServers.name, unitId: mcpServers.unitId }).from(mcpServers),
    ownUnitIds(actor),
  ]);
  const all = { models, environments: envs, tools };
  const names = new Map(RESOURCE_KINDS.flatMap((k) => all[k].filter((r) => sight(actor, ACCESS[k].permission, mine)(r.unitId)).map((r) => [r.id, r.name] as const)));
  const asked = accessFromForm((k) => (fd.has(k) ? String(fd.get(k)) : null), (k) => fd.getAll(k).map(String));
  const access = Object.fromEntries(RESOURCE_KINDS.map((k) => [k, asked[k]?.filter((id) => names.has(id)) ?? null])) as Record<ResourceKind, string[] | null>;
  const show = (a: TeamAccessConfig) => Object.fromEntries(RESOURCE_KINDS.map((k) => [ACCESS[k].label, a[k] == null ? "Everything" : a[k].map((id) => names.get(id) ?? "removed").join(", ") || "Nothing"]));
  return { access, changes: diffFields(show(before), show(access)) };
}

/** Every unit the signed-in person may see, with its teams, admins and what it owns. */
export async function unitsWithDetails(actor?: Actor) {
  const me = actor ?? (await currentUser());
  const { units } = await ownership("manage_members", me);
  if (!units.length) return [];
  const ids = units.map((u) => u.id);
  const [rows, teamRows, adminRows, provs, envs, tools, repoRows] = await Promise.all([
    db.select().from(businessUnits).where(inArray(businessUnits.id, ids)).orderBy(asc(businessUnits.name)),
    db.select({ id: teams.id, name: teams.name, unitId: teams.unitId, costCentre: teams.costCentre }).from(teams).where(inArray(teams.unitId, ids)).orderBy(asc(teams.name)),
    db
      // Removed people too: a flag kept by a removal by hand comes back with a restore, so the Admins tab shows it to be cleared.
      .select({ unitId: businessUnitAdmins.unitId, id: users.id, name: users.name, email: users.email, status: users.status, managedById: businessUnitAdmins.managedBy, managedBy: identityProviders.name })
      .from(businessUnitAdmins)
      .innerJoin(users, eq(businessUnitAdmins.userId, users.id))
      // A flag an identity provider group set (gustwork#219): "Managed by Okta".
      .leftJoin(identityProviders, eq(businessUnitAdmins.managedBy, identityProviders.id))
      .where(inArray(businessUnitAdmins.unitId, ids))
      .orderBy(asc(users.name)),
    db.select({ id: providers.id, name: providers.name, unitId: providers.unitId }).from(providers).where(inArray(providers.unitId, ids)).orderBy(asc(providers.name)),
    db.select({ id: environments.id, name: environments.name, unitId: environments.unitId }).from(environments).where(inArray(environments.unitId, ids)).orderBy(asc(environments.name)),
    db.select({ id: mcpServers.id, name: mcpServers.name, unitId: mcpServers.unitId }).from(mcpServers).where(inArray(mcpServers.unitId, ids)).orderBy(asc(mcpServers.name)),
    db.select({ unitId: repositoryOwners.unitId }).from(repositoryOwners).where(inArray(repositoryOwners.unitId, ids)),
  ]);
  const of = <T extends { unitId: string | null }>(list: T[], id: string) => list.filter((r) => r.unitId === id);
  return rows.map((u) => ({
    ...u,
    teams: of(teamRows, u.id),
    admins: of(adminRows, u.id),
    /** Repositories: how many names and patterns it owns (gustwork#186). */
    owns: { models: of(provs, u.id), environments: of(envs, u.id), tools: of(tools, u.id), repositories: of(repoRows, u.id).length },
  }));
}

export type UnitDetails = Awaited<ReturnType<typeof unitsWithDetails>>[number];

/**
 * Refuses a workspace or docs source of `teamId` (null: a workspace without a team) on a
 * repository that team may not use: another business unit's, or one of the organization's that
 * isn't shared with the team's unit (gustwork#186). The message goes under the form's `field`.
 */
export async function assertRepoUsable(repo: string, teamId: string | null, field: string) {
  const [teamRows, rules, units] = await Promise.all([loadTeamAccess(db), loadRepoRules(db), unitList()]);
  const d = checkRepo(teamRows, teamId ? [teamId] : [], repo, rules, (id) => units.find((u) => u.id === id)?.name ?? "another");
  if (!d.allowed) throw new UserError(`${d.reason} Pick another repository or team, or ask an organization admin.`, field);
}

/**
 * What business units may hand out (gustwork#222): the roles the organization lets a unit's admin
 * invite people as or give them, and which teams are in a unit (a lead there is held to the same list).
 */
export async function unitInviteRules(): Promise<UnitInviteRules> {
  const [policy, rows, custom] = await Promise.all([orgPolicy(), db.select({ id: teams.id }).from(teams).where(isNotNull(teams.unitId)), customRoles()]);
  const names = new Map(custom.map((r) => [r.id, r.name]));
  // A custom role deleted since the policy was saved drops out of the list.
  const roles = unitRoleKeys(policy).filter((k) => k === "member" || k === "viewer" || names.has(k));
  return { roles, teamsInUnits: new Set(rows.map((r) => r.id)), names };
}

/** The business units of `teamIds`, for the audit log: names to read, ids for a unit admin's part of the log. */
export async function unitsOfTeams(teamIds: readonly string[]): Promise<{ businessUnits: string[]; unitIds: string[] } | null> {
  if (!teamIds.length) return null;
  const rows = await db
    .select({ id: businessUnits.id, name: businessUnits.name })
    .from(teams)
    .innerJoin(businessUnits, eq(teams.unitId, businessUnits.id))
    .where(inArray(teams.id, [...teamIds]));
  const units = [...new Map(rows.map((r) => [r.id, r.name])).entries()];
  return units.length ? { businessUnits: units.map(([, n]) => n).sort(), unitIds: units.map(([id]) => id) } : null;
}
