import "server-only";
import { randomBytes } from "node:crypto";
import type { AuditActor, AuditInput } from "@gustwork/core";
import { serviceAccounts, serviceAccountTokens, teams, workspaces } from "@gustwork/db";
import { asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { auditAs } from "./audit";
import { db } from "./db";
import { SERVICE_TOKEN_PREFIX, serviceTokenState, type ServiceScope } from "./service-scopes";
import { hashToken } from "./tokens";

/**
 * Service accounts (docs/integrations.md, "Service accounts"): non-human identities for CI and deploy
 * systems. A request made with one of their tokens never becomes a person's actor; the few routes
 * that accept them (`api(..., { service })` in lib/api.ts) get a `ServiceCaller` instead.
 */

/** Who is calling with a service account token, and what that token reaches. */
export interface ServiceCaller {
  id: string;
  name: string;
  organizationId: string;
  scopes: ServiceScope[];
  tokenId: string;
  tokenName: string;
  /** null: every workspace. */
  workspaceIds: string[] | null;
}

export const newServiceToken = () => `${SERVICE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;

export type ServiceAuth = { caller: ServiceCaller } | { refused: "unauthorized" | "expired" | "disabled" };

/** The service account behind a "gustwork_svc_..." token, or why it is refused. Run inside its organization. */
export async function authenticateServiceToken(token: string, now = new Date()): Promise<ServiceAuth> {
  const [row] = await db
    .select({ t: serviceAccountTokens, a: serviceAccounts })
    .from(serviceAccountTokens)
    .innerJoin(serviceAccounts, eq(serviceAccountTokens.serviceAccountId, serviceAccounts.id))
    .where(eq(serviceAccountTokens.tokenHash, hashToken(token)));
  if (!row) return { refused: "unauthorized" };
  const state = serviceTokenState(row.t, row.a, now);
  if (state === "revoked") return { refused: "unauthorized" };
  if (state !== "ok") return { refused: state };
  return {
    caller: {
      id: row.a.id,
      name: row.a.name,
      organizationId: row.a.organizationId,
      scopes: row.a.scopes as ServiceScope[],
      tokenId: row.t.id,
      tokenName: row.t.name,
      workspaceIds: row.t.workspaceIds,
    },
  };
}

export async function markServiceTokenUsed(tokenId: string): Promise<void> {
  await db.update(serviceAccountTokens).set({ lastUsedAt: new Date() }).where(eq(serviceAccountTokens.id, tokenId));
}

/** How a service account appears in the audit log: never as a person. */
export const serviceAuditActor = (c: { id: string; name: string }): AuditActor => ({ id: c.id, name: `${c.name} (service account)`, kind: "system" });

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Records something a service account did over the API, naming the token it used. */
export async function auditService(caller: ServiceCaller, input: AuditInput, tx?: Tx): Promise<void> {
  await auditAs(caller.organizationId, serviceAuditActor(caller), { ...input, data: { ...input.data, serviceAccountId: caller.id, via: caller.tokenName } }, "cli", tx);
}

/** A `where` condition limiting `column` (a workspace id) to the workspaces the caller's token reaches. */
export function inServiceWorkspaces(column: AnyPgColumn, caller: ServiceCaller): SQL | undefined {
  if (caller.workspaceIds === null) return undefined;
  return caller.workspaceIds.length ? inArray(column, caller.workspaceIds) : sql`false`;
}

/** The workspaces the caller's token reaches, oldest first. */
export async function serviceWorkspaces(caller: ServiceCaller) {
  return db.select().from(workspaces).where(inServiceWorkspaces(workspaces.id, caller)).orderBy(asc(workspaces.createdAt));
}

/** People > Service accounts: every account with its owner team and live tokens. */
export async function listServiceAccounts() {
  const [accounts, tokens] = await Promise.all([
    db
      .select({ a: serviceAccounts, teamName: teams.name })
      .from(serviceAccounts)
      .leftJoin(teams, eq(serviceAccounts.ownerTeamId, teams.id))
      .orderBy(asc(sql`lower(${serviceAccounts.name})`)),
    db
      .select({ accountId: serviceAccountTokens.serviceAccountId, lastUsedAt: serviceAccountTokens.lastUsedAt, expiresAt: serviceAccountTokens.expiresAt })
      .from(serviceAccountTokens)
      .where(isNull(serviceAccountTokens.revokedAt)),
  ]);
  const now = Date.now();
  return accounts.map(({ a, teamName }) => {
    const mine = tokens.filter((t) => t.accountId === a.id);
    const used = mine.map((t) => t.lastUsedAt?.getTime() ?? 0).reduce((x, y) => Math.max(x, y), 0);
    return { ...a, teamName, liveTokens: mine.filter((t) => t.expiresAt.getTime() > now).length, lastUsedAt: used ? new Date(used) : null };
  });
}

/** One service account with all its tokens (revoked ones too, for the record), or null. */
export async function serviceAccountDetail(id: string) {
  const [row] = await db.select({ a: serviceAccounts, teamName: teams.name }).from(serviceAccounts).leftJoin(teams, eq(serviceAccounts.ownerTeamId, teams.id)).where(eq(serviceAccounts.id, id));
  if (!row) return null;
  const tokens = await db.select().from(serviceAccountTokens).where(eq(serviceAccountTokens.serviceAccountId, id)).orderBy(desc(serviceAccountTokens.createdAt));
  return { ...row.a, teamName: row.teamName, tokens };
}
