"use server";

import { RETENTION_INFO, SCOPED_RETENTION_KINDS, UNIT_ADMIN_PERMISSIONS, assertAllowed, canRemoveByHand, check, checkGrantPermissions, diffFields, parseCostCentre, parseRepoPattern, parseScopeRetention, repoSharingFromForm, scopeRetentionLabel } from "@gustwork/core";
import { businessUnitAdmins, businessUnits, customReviewers, environments, mcpServers, organizations, providers, repositoryOwners, teams, users } from "@gustwork/db";
import { and, count, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/access";
import { withAudit } from "@/lib/audit";
import { authorize, authorizeAnywhere, enforce, enforceIn, type CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { managedUnits } from "@/lib/identity";
import { attempt, UserError } from "@/lib/result";
import { accessChange } from "@/lib/units";

/**
 * People > Business units (docs/business-units.md). A unit is a set of teams with its own admins.
 * Creating units, naming their admins, their cost centre, moving teams between them and sharing
 * the organization's models, environments and tools with them are the organization's decisions:
 * every action here needs the role's own permission, which a unit admin never gets from
 * administering a unit. The one exception is a team's cost centre, which the team's unit sets.
 * Every change is audited.
 */

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const UNITS = "/admin/people/units";
const refresh = () => revalidatePath("/", "layout");

async function unitOf(unitId: string) {
  const [u] = isUuid(unitId) ? await db.select().from(businessUnits).where(eq(businessUnits.id, unitId)) : [];
  if (!u) throw new Error("business unit not found");
  return u;
}

const target = (u: { id: string; name: string }) => ({ type: "unit", id: u.id, name: u.name });

async function nameTaken(name: string, exceptId?: string) {
  const [row] = await db.select({ id: businessUnits.id }).from(businessUnits).where(eq(businessUnits.name, name));
  return !!row && row.id !== exceptId;
}

export async function createUnit(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const name = field(fd, "name").slice(0, 120);
    if (!name) throw new UserError("Give the business unit a name.", "name");
    const costCentre = parseCostCentre(field(fd, "costCentre"));
    if (costCentre) assertAllowed(check(actor, "manage_budgets"));
    if (await nameTaken(name)) throw new UserError(`Another business unit is already called ${name}. Pick another name.`, "name");
    const unit = await withAudit(
      actor,
      async (tx) => (await tx.insert(businessUnits).values({ name, costCentre }).returning({ id: businessUnits.id }))[0]!,
      (u) => ({ action: "unit.created", target: target({ id: u.id, name }), data: { costCentre } }),
    );
    refresh();
    redirect(`${UNITS}/${unit.id}`);
  });
}

/** Renames a unit or changes its cost centre. The cost centre decides where finance charges its spend, so it also needs Manage budgets. */
export async function updateUnit(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const unit = await unitOf(unitId);
    const name = field(fd, "name").slice(0, 120);
    if (!name) throw new UserError("Give the business unit a name.", "name");
    const costCentre = parseCostCentre(field(fd, "costCentre"));
    if (costCentre !== unit.costCentre) assertAllowed(check(actor, "manage_budgets"));
    if (await nameTaken(name, unit.id)) throw new UserError(`Another business unit is already called ${name}. Pick another name.`, "name");
    const changes = diffFields({ Name: unit.name, "Cost centre": unit.costCentre }, { Name: name, "Cost centre": costCentre });
    await withAudit(actor, (tx) => tx.update(businessUnits).set({ name, costCentre }).where(eq(businessUnits.id, unit.id)), () =>
      changes.length ? { action: "unit.updated", target: target({ id: unit.id, name }), changes } : null,
    );
    refresh();
  });
}

/**
 * Deletes a unit. Its teams stay and become the organization's; its admins lose what the unit
 * gave them. Refused while the unit owns a model provider, environment or tool server: those
 * were only ever for this unit, so they are deleted or kept by a person, never widened to
 * everyone by a side effect.
 */
export async function deleteUnit(unitId: string, _fd?: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const unit = await unitOf(unitId);
    const teamRows = await db.select({ name: teams.name }).from(teams).where(eq(teams.unitId, unit.id));
    await withAudit(
      actor,
      async (tx) => {
        // Lock the unit's row before counting: adding something to the unit takes a key-share lock on
        // it, so an add either commits first and is counted here, or waits and then fails because the
        // unit is gone. Without this, one added between the count and the delete would become the
        // organization's (the foreign keys set null) and open to every team.
        await tx.select({ id: businessUnits.id }).from(businessUnits).where(eq(businessUnits.id, unit.id)).for("update");
        const owned: number[] = [];
        for (const t of [providers, environments, mcpServers]) owned.push((await tx.select({ n: count() }).from(t).where(eq(t.unitId, unit.id)))[0]?.n ?? 0);
        if (owned.some((n) => n > 0)) {
          throw new UserError(`${unit.name} still owns ${owned[0]} model provider(s), ${owned[1]} environment(s) and ${owned[2]} tool server(s). Delete them first, so nothing of the unit's is opened to everyone.`);
        }
        // Its repositories too: once the unit is gone they would be the organization's, open to every team (gustwork#186).
        const [repos] = await tx.select({ n: count() }).from(repositoryOwners).where(eq(repositoryOwners.unitId, unit.id));
        if ((repos?.n ?? 0) > 0) {
          throw new UserError(`${unit.name} still owns ${repos!.n} repository rule(s). Remove them on its Repositories tab first, so none of its code is opened to everyone.`);
        }
        // Its reviewers too: deleting the unit would delete them, and leave their versions behind under a name anyone could take (gustwork#220).
        const [reviewers] = await tx.select({ n: count() }).from(customReviewers).where(eq(customReviewers.unitId, unit.id));
        if ((reviewers?.n ?? 0) > 0) {
          throw new UserError(`${unit.name} still owns ${reviewers!.n} reviewer(s). Delete them under Admin > Reviewers first, so none of its prompts run as the organization's.`);
        }
        await tx.delete(businessUnits).where(eq(businessUnits.id, unit.id));
      },
      {
        action: "unit.deleted",
        target: target(unit),
        data: { costCentre: unit.costCentre, teams: teamRows.map((t) => t.name) },
      },
    );
    refresh();
    redirect(UNITS);
  });
}

async function memberOf(orgId: string, userId: string) {
  const [u] = isUuid(userId) ? await db.select({ id: users.id, name: users.name, status: users.status }).from(users).where(and(eq(users.id, userId), eq(users.organizationId, orgId))) : [];
  if (!u || u.status !== "active") throw new Error("person not found");
  return u;
}

/**
 * A unit's admin gets every one of UNIT_ADMIN_PERMISSIONS there, so naming one, and handing the
 * unit's admins a team, follow the rule for roles: you can't grant permissions you don't hold.
 * Without it, "Manage members" alone would be enough to manage every team (gustwork#363).
 */
const assertMayGrantUnit = (actor: CurrentUser) => enforce(actor, checkGrantPermissions(actor, UNIT_ADMIN_PERMISSIONS), "manage_members");

/** Makes someone an admin of the unit. Their role stays what it was: the unit gives them its own permissions inside the unit only. */
export async function addUnitAdmin(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    await assertMayGrantUnit(actor);
    const unit = await unitOf(unitId);
    // A unit whose admins follow identity provider groups takes no hand edits (gustwork#219).
    const by = (await managedUnits(actor.organizationId)).get(unit.id);
    if (by) throw new UserError(`${unit.name}'s admins are managed by ${by.name}. Add the person to a mapped group in ${by.name} instead.`);
    const user = await memberOf(actor.organizationId, field(fd, "userId"));
    await withAudit(
      actor,
      (tx) => tx.insert(businessUnitAdmins).values({ unitId: unit.id, userId: user.id }).onConflictDoNothing().returning({ userId: businessUnitAdmins.userId }),
      // Already an admin: nothing changed, nothing to record.
      (added) => (added.length ? { action: "unit.admin_added", target: target(unit), data: { person: user.name, personId: user.id } } : null),
    );
    refresh();
  });
}

export async function removeUnitAdmin(unitId: string, userId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const unit = await unitOf(unitId);
    const [user] = isUuid(userId) ? await db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.id, userId), eq(users.organizationId, actor.organizationId))) : [];
    if (!user) throw new Error("person not found");
    // In a mapped unit, only a flag the provider did not set may be removed by hand: the provider would set its own again.
    const by = (await managedUnits(actor.organizationId)).get(unit.id);
    if (by) {
      const [flag] = await db.select({ managedBy: businessUnitAdmins.managedBy }).from(businessUnitAdmins).where(and(eq(businessUnitAdmins.unitId, unit.id), eq(businessUnitAdmins.userId, user.id)));
      if (flag && !canRemoveByHand(flag, [by.providerId])) throw new UserError(`${user.name} is an admin of ${unit.name} through a ${by.name} group. Remove them from the group in ${by.name} instead.`);
    }
    await withAudit(
      actor,
      (tx) => tx.delete(businessUnitAdmins).where(and(eq(businessUnitAdmins.unitId, unit.id), eq(businessUnitAdmins.userId, user.id))).returning({ userId: businessUnitAdmins.userId }),
      (removed) => (removed.length ? { action: "unit.admin_removed", target: target(unit), data: { person: user.name, personId: user.id } } : null),
    );
    refresh();
  });
}

/** Moves a team into a unit, to another one, or back to the organization (an empty `unitId`). Its workspaces, budget and spend go with it. */
export async function setTeamUnit(teamId: string, fd: FormData) {
  return moveTeam(teamId, field(fd, "unitId"));
}

/** "Move team here" on a unit's page: the same move, with the team picked in the form. */
export async function addTeamToUnit(unitId: string, fd: FormData) {
  return moveTeam(field(fd, "teamId"), unitId);
}

async function moveTeam(teamId: string, unitId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    // Taking a team out of a unit gives nobody anything; putting it into one does.
    if (unitId) await assertMayGrantUnit(actor);
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    const next = unitId ? await unitOf(unitId) : null;
    const [previous] = team.unitId ? await db.select({ name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.id, team.unitId)) : [];
    const none = "The organization";
    await withAudit(actor, (tx) => tx.update(teams).set({ unitId: next?.id ?? null }).where(eq(teams.id, team.id)), () =>
      (next?.id ?? null) === team.unitId
        ? null
        : { action: "team.unit_changed", target: { type: "team", id: team.id, name: team.name }, changes: [{ field: "Business unit", before: previous?.name ?? none, after: next?.name ?? none }] },
    );
    refresh();
  });
}

/**
 * Unit > Sharing: which of the organization's models, environments and tools the unit's teams may
 * use. It is the most a team's own access list can allow, so the unit's admins can't widen it.
 * Like Team > Access, it needs the permission to manage all three for the whole organization.
 */
export async function setUnitAccess(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_models");
    assertAllowed(check(actor, "manage_environments"));
    assertAllowed(check(actor, "manage_tools"));
    const unit = await unitOf(unitId);
    const { access, changes } = await accessChange(actor, unit.access, fd);
    // Repositories are saved by their own form (setUnitRepoSharing) and kept here.
    await withAudit(actor, (tx) => tx.update(businessUnits).set({ access: { ...access, repos: unit.access.repos ?? null } }).where(eq(businessUnits.id, unit.id)), () =>
      changes.length ? { action: "unit.access_changed", target: target(unit), changes } : null,
    );
    refresh();
  });
}

/*
 * Repositories a unit owns (gustwork#186, docs/business-units.md): a full name or a pattern. Only
 * the unit's teams may create workspaces and docs sources on them, and only their runs find them
 * in code search. Which unit owns what code is the organization's decision: it needs Manage
 * members (the units) and Manage workspaces (what workspaces may be on), by role.
 */
async function authorizeRepos() {
  const actor = await authorize("manage_members");
  assertAllowed(check(actor, "manage_workspaces"));
  return actor;
}

export async function addUnitRepository(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeRepos();
    const unit = await unitOf(unitId);
    let pattern: string;
    try {
      pattern = parseRepoPattern(field(fd, "pattern"));
    } catch (e) {
      throw new UserError((e as Error).message, "pattern");
    }
    const added = await withAudit(
      actor,
      // The foreign key takes a key-share lock on the unit, so a unit being deleted at the same moment either sees this row or makes the insert fail.
      (tx) => tx.insert(repositoryOwners).values({ unitId: unit.id, pattern }).onConflictDoNothing().returning({ id: repositoryOwners.id }),
      (rows) => (rows.length ? { action: "unit.repository_added", target: target(unit), data: { pattern } } : null),
    );
    if (!added.length) {
      // One name or pattern has one owner: say which unit has it.
      const [taken] = await db
        .select({ unitId: repositoryOwners.unitId, unit: businessUnits.name })
        .from(repositoryOwners)
        .innerJoin(businessUnits, eq(businessUnits.id, repositoryOwners.unitId))
        .where(eq(repositoryOwners.pattern, pattern));
      throw new UserError(!taken || taken.unitId === unit.id ? `${unit.name} already owns ${pattern}.` : `${pattern} already belongs to ${taken.unit}. Remove it there first.`, "pattern");
    }
    refresh();
  });
}

export async function removeUnitRepository(unitId: string, ruleId: string, _fd?: FormData) {
  return attempt(async () => {
    const actor = await authorizeRepos();
    const unit = await unitOf(unitId);
    const [rule] = isUuid(ruleId) ? await db.select().from(repositoryOwners).where(and(eq(repositoryOwners.id, ruleId), eq(repositoryOwners.unitId, unit.id))) : [];
    if (!rule) throw new Error("repository rule not found");
    await withAudit(
      actor,
      (tx) => tx.delete(repositoryOwners).where(eq(repositoryOwners.id, rule.id)).returning({ id: repositoryOwners.id }),
      (removed) => (removed.length ? { action: "unit.repository_removed", target: target(unit), data: { pattern: rule.pattern } } : null),
    );
    refresh();
  });
}

/** Unit > Sharing > Repositories: every repository the organization owns (the default), or only the ones listed, by name or pattern. */
export async function setUnitRepoSharing(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeRepos();
    const unit = await unitOf(unitId);
    let repos: string[] | null;
    try {
      repos = repoSharingFromForm(field(fd, "reposMode") || null, String(fd.get("repos") ?? ""));
    } catch (e) {
      throw new UserError((e as Error).message, "repos");
    }
    const describe = (list: string[] | null | undefined) => (list == null ? "Everything" : list.join(", ") || "Nothing");
    const changes = diffFields({ Repositories: describe(unit.access.repos) }, { Repositories: describe(repos) });
    await withAudit(actor, (tx) => tx.update(businessUnits).set({ access: { ...unit.access, repos } }).where(eq(businessUnits.id, unit.id)), () =>
      changes.length ? { action: "unit.repo_sharing_changed", target: target(unit), changes } : null,
    );
    refresh();
  });
}

/** A team's own cost centre, which wins over its unit's. Set by whoever manages the team's budgets: the organization, or the team's unit. */
export async function setTeamCostCentre(teamId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorizeAnywhere("manage_budgets");
    const [team] = isUuid(teamId) ? await db.select().from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, actor.organizationId))) : [];
    if (!team) throw new Error("team not found");
    await enforceIn(actor, "manage_budgets", { unitId: team.unitId });
    let costCentre: string | null;
    try {
      costCentre = parseCostCentre(field(fd, "costCentre"));
    } catch (e) {
      throw new UserError((e as Error).message, "costCentre");
    }
    await withAudit(actor, (tx) => tx.update(teams).set({ costCentre }).where(eq(teams.id, team.id)), () =>
      costCentre === team.costCentre
        ? null
        : { action: "team.cost_centre_changed", target: { type: "team", id: team.id, name: team.name }, changes: [{ field: "Cost centre", before: team.costCentre ?? "None", after: costCentre ?? "None" }] },
    );
    refresh();
  });
}

/**
 * Unit > Retention (gustwork#223, docs/data.md): the unit's own periods for its teams' workspaces,
 * shorter than the organization's (longer only where Admin → Data allows it). How long the
 * organization's data is kept is the owner's decision, like the organization's own periods.
 */
export async function setUnitRetention(unitId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    const unit = await unitOf(unitId);
    const [o] = await db.select({ retention: organizations.retention, longer: organizations.retentionScopesLonger }).from(organizations).where(eq(organizations.id, actor.organizationId));
    const { settings, problem } = parseScopeRetention((k) => fd.get(k) as string | null, o?.retention, o?.longer ?? false);
    if (problem) throw new UserError(problem.message, problem.kind);
    const before = unit.retention ?? {};
    const changes = SCOPED_RETENTION_KINDS.filter((k) => before[k] !== settings[k]).map((k) => ({ field: RETENTION_INFO[k].label, before: scopeRetentionLabel(before[k]), after: scopeRetentionLabel(settings[k]) }));
    if (!changes.length) return;
    await withAudit(actor, (tx) => tx.update(businessUnits).set({ retention: Object.keys(settings).length ? settings : null }).where(eq(businessUnits.id, unit.id)), {
      action: "unit.retention_changed",
      target: target(unit),
      changes,
      data: { retention: settings },
    });
    revalidatePath(`${UNITS}/${unit.id}`);
  });
}
