"use server";

import { checkGrantPermissions } from "@gustwork/core";
import { serviceAccounts, serviceAccountTokens, teams, workspaces } from "@gustwork/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { isUuid } from "@/lib/access";
import { withAudit } from "@/lib/audit";
import { authorize, type CurrentUser, enforce } from "@/lib/auth";
import { db } from "@/lib/db";
import { type ActionResult, attempt, UserError } from "@/lib/result";
import { newServiceToken } from "@/lib/service-accounts";
import { parseServiceScopes, rotatedExpiry, rotationDays, scopeLabel, scopePermissions, serviceTokenDays, serviceTokenExpiry } from "@/lib/service-scopes";
import { hashToken } from "@/lib/tokens";

/*
 * People > Service accounts (docs/integrations.md, "Service accounts"). Organization admins only
 * (Manage members at organization level); every change is audited in the same transaction.
 */

const PAGE = "/admin/people/service-accounts";
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const refresh = () => revalidatePath(PAGE, "layout");
const target = (a: { id: string; name: string }) => ({ type: "service_account", id: a.id, name: a.name });

async function account(id: string) {
  const [a] = isUuid(id) ? await db.select().from(serviceAccounts).where(eq(serviceAccounts.id, id)) : [];
  if (!a) throw new UserError("That service account no longer exists.");
  return a;
}

async function ownerTeam(fd: FormData) {
  const id = field(fd, "ownerTeamId");
  const [t] = isUuid(id) ? await db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.id, id)) : [];
  if (!t) throw new UserError("Choose the team that owns it.", "ownerTeamId");
  return t;
}

function nameFrom(fd: FormData) {
  const name = field(fd, "name").slice(0, 100);
  if (!name) throw new UserError("Give it a name.", "name");
  return name;
}

function scopesFrom(fd: FormData) {
  try {
    return parseServiceScopes(fd.getAll("scope").map(String));
  } catch (e) {
    throw new UserError((e as Error).message, "scope");
  }
}

/**
 * Scopes stand in for permissions (SCOPE_PERMISSIONS): saving them on an account, or minting a token
 * that carries them, needs the actor to hold every one, like assigning a role.
 */
async function assertCanGrant(actor: CurrentUser, scopes: readonly string[]) {
  await enforce(actor, checkGrantPermissions(actor, scopePermissions(scopes)), "manage_members");
}

export async function createServiceAccount(fd: FormData) {
  const r = await attempt(async () => {
    const actor = await authorize("manage_members");
    const [name, team, scopes] = [nameFrom(fd), await ownerTeam(fd), scopesFrom(fd)];
    await assertCanGrant(actor, scopes);
    const created = await withAudit(
      actor,
      async (tx) => (await tx.insert(serviceAccounts).values({ name, ownerTeamId: team.id, scopes, createdBy: actor.id }).returning({ id: serviceAccounts.id, name: serviceAccounts.name }))[0]!,
      (a) => ({ action: "service_account.created", target: target(a), data: { team: team.name, scopes } }),
    );
    refresh();
    return created.id;
  });
  if (r.ok) redirect(`${PAGE}/${r.data}`);
  return r;
}

/** Name, owner team and scopes. New scopes apply to the account's tokens from their next request. */
export async function updateServiceAccount(id: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    const [name, team, scopes] = [nameFrom(fd), await ownerTeam(fd), scopesFrom(fd)];
    await assertCanGrant(actor, scopes);
    const [before] = a.ownerTeamId ? await db.select({ name: teams.name }).from(teams).where(eq(teams.id, a.ownerTeamId)) : [];
    const show = (s: readonly string[]) => s.map(scopeLabel).join(", ") || "None";
    const changes = [
      { field: "Name", before: a.name, after: name },
      { field: "Owner team", before: before?.name ?? null, after: team.name },
      { field: "Scopes", before: show(a.scopes), after: show(scopes) },
    ].filter((c) => c.before !== c.after);
    if (!changes.length) return;
    await withAudit(actor, (tx) => tx.update(serviceAccounts).set({ name, ownerTeamId: team.id, scopes }).where(eq(serviceAccounts.id, a.id)), {
      action: "service_account.changed",
      target: target({ id: a.id, name }),
      changes,
    });
    refresh();
  });
}

/** Disable stops every token at once; Enable lets the unexpired ones work again. An account needs an owner team to be enabled. */
export async function setServiceAccountEnabled(id: string, enabled: boolean) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    if (enabled === !a.disabledAt) return;
    if (enabled && !a.ownerTeamId) throw new UserError("Choose an owner team first: its last one was deleted.");
    await withAudit(actor, (tx) => tx.update(serviceAccounts).set({ disabledAt: enabled ? null : new Date() }).where(eq(serviceAccounts.id, a.id)), {
      action: enabled ? "service_account.enabled" : "service_account.disabled",
      target: target(a),
    });
    refresh();
  });
}

export async function deleteServiceAccount(id: string) {
  const r = await attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    await withAudit(actor, (tx) => tx.delete(serviceAccounts).where(eq(serviceAccounts.id, a.id)), { action: "service_account.deleted", target: target(a) });
    refresh();
  });
  if (r.ok) redirect(PAGE);
  return r;
}

/** Workspaces from the form: "all", or the ticked ones (at least one, all of them existing). */
async function workspacesFrom(fd: FormData): Promise<{ ids: string[] | null; names: string[] }> {
  if (field(fd, "reach") !== "some") return { ids: null, names: [] };
  const ids = [...new Set(fd.getAll("workspace").map(String).filter(isUuid))];
  const rows = ids.length ? await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(inArray(workspaces.id, ids)) : [];
  if (!rows.length) throw new UserError("Choose at least one workspace, or All workspaces.", "workspace");
  return { ids: rows.map((w) => w.id), names: rows.map((w) => w.name) };
}

export async function createServiceAccountToken(id: string, fd: FormData): Promise<ActionResult<{ token: string }>> {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    await assertCanGrant(actor, a.scopes);
    const name = field(fd, "name").slice(0, 100) || "CI";
    let days: number;
    try {
      days = serviceTokenDays(field(fd, "days"));
    } catch (e) {
      throw new UserError((e as Error).message, "days");
    }
    const reach = await workspacesFrom(fd);
    const token = newServiceToken();
    const expiresAt = serviceTokenExpiry(days);
    await withAudit(
      actor,
      async (tx) => (await tx.insert(serviceAccountTokens).values({ serviceAccountId: a.id, name, tokenHash: hashToken(token), workspaceIds: reach.ids, expiresAt, createdBy: actor.id }).returning({ id: serviceAccountTokens.id }))[0]!,
      (t) => ({
        action: "service_account.token_created",
        target: { type: "service_account_token", id: t.id, name },
        data: { account: a.name, serviceAccountId: a.id, days, expiresAt: expiresAt.toISOString(), workspaces: reach.ids ? reach.names : "all" },
      }),
    );
    refresh();
    return { token };
  });
}

/**
 * Issues a replacement with the same name, workspaces and lifetime, and lets the old token work for
 * one more day (never longer than it had), so the pipeline can switch over without a 401.
 */
export async function rotateServiceAccountToken(id: string, tokenId: string): Promise<ActionResult<{ token: string }>> {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    await assertCanGrant(actor, a.scopes);
    const [old] = isUuid(tokenId)
      ? await db.select().from(serviceAccountTokens).where(and(eq(serviceAccountTokens.id, tokenId), eq(serviceAccountTokens.serviceAccountId, a.id), isNull(serviceAccountTokens.revokedAt)))
      : [];
    if (!old) throw new UserError("That token was revoked or no longer exists.");
    if (old.replacedBy) throw new UserError("That token was already rotated. Rotate its replacement instead.");
    const now = new Date();
    if (old.expiresAt <= now) throw new UserError("That token has expired. Create a new one instead.");
    const token = newServiceToken();
    const expiresAt = serviceTokenExpiry(rotationDays(old), now);
    const oldUntil = rotatedExpiry(old.expiresAt, now);
    await withAudit(
      actor,
      async (tx) => {
        const [fresh] = await tx
          .insert(serviceAccountTokens)
          .values({ serviceAccountId: a.id, name: old.name, tokenHash: hashToken(token), workspaceIds: old.workspaceIds, expiresAt, createdBy: actor.id })
          .returning({ id: serviceAccountTokens.id });
        if (!fresh) throw new Error("The new token could not be saved.");
        await tx.update(serviceAccountTokens).set({ expiresAt: oldUntil, replacedBy: fresh.id }).where(eq(serviceAccountTokens.id, old.id));
        return fresh;
      },
      (fresh) => ({
        action: "service_account.token_rotated",
        target: { type: "service_account_token", id: old.id, name: old.name },
        data: { account: a.name, serviceAccountId: a.id, replacedBy: fresh.id, oldStopsAt: oldUntil.toISOString(), expiresAt: expiresAt.toISOString() },
      }),
    );
    refresh();
    return { token };
  });
}

export async function revokeServiceAccountToken(id: string, tokenId: string) {
  return attempt(async () => {
    const actor = await authorize("manage_members");
    const a = await account(id);
    await withAudit(
      actor,
      (tx) =>
        isUuid(tokenId)
          ? tx
              .update(serviceAccountTokens)
              .set({ revokedAt: new Date() })
              .where(and(eq(serviceAccountTokens.id, tokenId), eq(serviceAccountTokens.serviceAccountId, a.id), isNull(serviceAccountTokens.revokedAt)))
              .returning({ id: serviceAccountTokens.id, name: serviceAccountTokens.name })
          : Promise.resolve([]),
      // Already revoked (two admins at once): nothing changed, nothing to record.
      (revoked) => (revoked[0] ? { action: "service_account.token_revoked", target: { type: "service_account_token", id: revoked[0].id, name: revoked[0].name }, data: { account: a.name, serviceAccountId: a.id } } : null),
    );
    refresh();
  });
}
