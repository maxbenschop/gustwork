/**
 * Hosted: one public GitHub App, with installations mapped to organizations (HALL-50,
 * docs/hosted.md section 2).
 *
 * `github_installations` spans organizations, so the app reaches it only through the
 * `gustwork_github_*` SECURITY DEFINER functions (migration 0018). Webhook functions take GitHub's
 * signed word for an installation; the others act on the handle's own scoped organization.
 * `github_claim_states` is an ordinary tenant table: the single-use `state` of a claim round trip.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { auditEvent } from "@gustwork/core";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "./index";
import { operatorActor } from "./operations";
import { auditEvents, githubClaimStates, githubInstallations, organizations } from "./schema";

interface Exec {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}
const rows = async <T>(db: Exec, q: ReturnType<typeof sql>) => ((await db.execute(q)) as { rows: T[] }).rows;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export interface GitHubAccount {
  id: number;
  login: string;
  type: "User" | "Organization";
}

/** What GitHub's signed webhook says about an installation. */
export interface InstallationSeen {
  installationId: number;
  account: GitHubAccount;
  sender: { id: number; login: string } | null;
  suspendedAt: Date | null;
}

/** `installation.created` and any later event naming an installation: record it (unclaimed when new). */
export async function recordInstallation(db: Exec, i: InstallationSeen): Promise<void> {
  await db.execute(sql`select gustwork_github_installation_seen(${i.installationId}::bigint, ${i.account.id}::bigint, ${i.account.login}, ${i.account.type},
    ${i.sender?.id ?? null}::bigint, ${i.sender?.login ?? null}, ${i.suspendedAt?.toISOString() ?? null}::timestamptz)`);
}

/** `installation.suspend` / `unsuspend`. A suspended installation mints nothing and its events are dropped. */
export async function setInstallationSuspended(db: Exec, installationId: number, at: Date | null): Promise<void> {
  await db.execute(sql`select gustwork_github_installation_suspended(${installationId}::bigint, ${at?.toISOString() ?? null}::timestamptz)`);
}

/** `installation.deleted`: forget the installation and pause the workspaces that used it. */
export async function removeInstallation(db: Exec, installationId: number): Promise<void> {
  await db.execute(sql`select gustwork_github_installation_removed(${installationId}::bigint)`);
}

/** Webhook routing: the organization holding the installation, or null (unknown, unclaimed or suspended: drop the event). */
export async function installationRoute(db: Exec, installationId: number): Promise<string | null> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return null;
  const [r] = await rows<{ org: string | null }>(db, sql`select gustwork_github_route(${installationId}::bigint) as org`);
  return r?.org ?? null;
}

export interface InstallationForClaim {
  account: GitHubAccount;
  /** `other`: another organization holds it. Which one is never said. */
  holder: "unclaimed" | "mine" | "other";
  suspended: boolean;
}

/** One installation as the scoped organization may see it while claiming; null when GitHub hasn't reported it. */
export async function installationForClaim(db: Exec, installationId: number): Promise<InstallationForClaim | null> {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return null;
  const [r] = await rows<{ account_id: string | number; account: string; account_type: "User" | "Organization"; holder: InstallationForClaim["holder"]; suspended: boolean }>(
    db,
    sql`select * from gustwork_github_installation_for_claim(${installationId}::bigint)`,
  );
  return r ? { account: { id: Number(r.account_id), login: r.account, type: r.account_type }, holder: r.holder, suspended: r.suspended } : null;
}

export type ClaimResult = "claimed" | "already" | "taken" | "unknown";

/**
 * Claims an installation for the scoped organization. Call it only after proving, with the
 * claimer's own GitHub user token, that `github` administers `accountId` (`githubAccountAdmin` in
 * @gustwork/forge-github). A claimed installation is never taken over.
 */
export async function claimInstallation(db: Exec, installationId: number, accountId: number, github: { id: number; login: string }, byUserId: string | null): Promise<ClaimResult> {
  if (!Number.isSafeInteger(github.id) || github.id <= 0 || !github.login) throw new Error("Not a GitHub account");
  const [r] = await rows<{ result: ClaimResult }>(
    db,
    sql`select gustwork_github_claim(${installationId}::bigint, ${accountId}::bigint, ${github.id}::bigint, ${github.login}, ${byUserId}::uuid) as result`,
  );
  return r!.result;
}

/** The scoped organization lets go of one of its installations. False: it isn't theirs. */
export async function releaseInstallation(db: Exec, installationId: number): Promise<boolean> {
  const [r] = await rows<{ ok: boolean }>(db, sql`select gustwork_github_release(${installationId}::bigint) as ok`);
  return r?.ok === true;
}

export interface OrganizationInstallation {
  installationId: number;
  account: string;
  accountType: "User" | "Organization";
  suspendedAt: Date | null;
  claimedAt: Date | null;
  claimedByGithubLogin: string | null;
}

/** The scoped organization's own installations: the only ones its runs may mint tokens from. */
export async function organizationInstallations(db: Exec): Promise<OrganizationInstallation[]> {
  const out = await rows<{ installation_id: string | number; account: string; account_type: "User" | "Organization"; suspended_at: string | Date | null; claimed_at: string | Date | null; claimed_by_github_login: string | null }>(
    db,
    sql`select * from gustwork_github_installations()`,
  );
  return out.map((r) => ({
    installationId: Number(r.installation_id),
    account: r.account,
    accountType: r.account_type,
    suspendedAt: r.suspended_at ? new Date(r.suspended_at) : null,
    claimedAt: r.claimed_at ? new Date(r.claimed_at) : null,
    claimedByGithubLogin: r.claimed_by_github_login,
  }));
}

/** Installation ids the scoped organization may mint tokens from: its own, not suspended. */
export async function mintableInstallations(db: Exec): Promise<number[]> {
  return (await organizationInstallations(db)).filter((i) => !i.suspendedAt).map((i) => i.installationId);
}

/**
 * Operator console: moves an installation to another organization (or frees it with `to: null`),
 * after checking with the GitHub account's owners. Audited on both organizations, with the
 * operator's `reason`. Workspaces of the old holder on that account are paused, the new holder's
 * resumed. Needs the system handle. False: unknown installation or organization, or already there.
 */
export async function moveInstallation(system: Db, installationId: number, to: string | null, operator: string, reason?: string): Promise<boolean> {
  return system.transaction(async (tx) => {
    const [row] = await tx.select().from(githubInstallations).where(eq(githubInstallations.installationId, installationId)).for("update");
    if (!row || row.organizationId === to) return false;
    if (to) {
      const [org] = await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, to));
      if (!org) return false;
    }
    await tx
      .update(githubInstallations)
      .set({ organizationId: to, claimedByGithubId: null, claimedByGithubLogin: null, claimedBy: null, claimedAt: to ? new Date() : null })
      .where(eq(githubInstallations.installationId, installationId));
    if (row.organizationId) await tx.execute(sql`select gustwork_github_pause_account(${row.organizationId}::uuid, ${row.account}, true)`);
    if (to) await tx.execute(sql`select gustwork_github_pause_account(${to}::uuid, ${row.account}, false)`);
    const target = { type: "github_installation", id: String(installationId), name: row.account };
    const actor = operatorActor(operator);
    for (const [org, direction] of [
      [row.organizationId, "out"],
      [to, "in"],
    ] as const) {
      if (org) await tx.insert(auditEvents).values(auditEvent({ action: "github.installation_moved", target, data: { direction, operator, ...(reason ? { reason } : {}) } }, { organizationId: org, actor, source: "system" }));
    }
    return true;
  });
}

/* ---- Claim states: the single-use `state` of a GitHub round trip that may claim an installation. ---- */

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** How long each kind of state lasts: a few minutes on GitHub, or a few days for an owner to open the link. */
export const CLAIM_STATE_TTL_MS = { connect: 30 * 60_000, approve: 7 * 24 * 3600_000 } as const;

export type ClaimStateKind = keyof typeof CLAIM_STATE_TTL_MS;

/** Makes a state for the scoped organization; returns the secret (only its hash is stored). */
export async function createClaimState(
  db: Pick<Db, "insert">,
  s: { kind: ClaimStateKind; userId: string | null; installationId?: number | null; now?: Date },
): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  const now = s.now ?? new Date();
  await db.insert(githubClaimStates).values({
    secretHash: hash(secret),
    kind: s.kind,
    userId: s.userId,
    installationId: s.installationId ?? null,
    expiresAt: new Date(now.getTime() + CLAIM_STATE_TTL_MS[s.kind]),
  });
  return secret;
}

export interface ClaimState {
  id: string;
  kind: ClaimStateKind;
  userId: string | null;
  installationId: number | null;
}

/** A live, unused state of the scoped organization, without using it up (the approval page shows it). */
export async function peekClaimState(db: Pick<Db, "select">, secret: string, kind: ClaimStateKind, now = new Date()): Promise<ClaimState | null> {
  if (!secret || secret.length > 200) return null;
  const [r] = await db
    .select()
    .from(githubClaimStates)
    .where(and(eq(githubClaimStates.secretHash, hash(secret)), eq(githubClaimStates.kind, kind), isNull(githubClaimStates.usedAt), gt(githubClaimStates.expiresAt, now)));
  return r ? { id: r.id, kind: r.kind, userId: r.userId, installationId: num(r.installationId) } : null;
}

/**
 * Uses a state up and returns it, or null when it is unknown, of another kind, another
 * organization's (row-level security hides it), expired or already used. Atomic: of two requests
 * with the same state, one wins. `userId` must match for a `connect` state.
 */
export async function consumeClaimState(db: Pick<Db, "update">, secret: string, want: { kind: ClaimStateKind; userId?: string | null }, now = new Date()): Promise<ClaimState | null> {
  if (!secret || secret.length > 200) return null;
  const [r] = await db
    .update(githubClaimStates)
    .set({ usedAt: now })
    .where(and(eq(githubClaimStates.secretHash, hash(secret)), eq(githubClaimStates.kind, want.kind), isNull(githubClaimStates.usedAt), gt(githubClaimStates.expiresAt, now)))
    .returning();
  if (!r) return null;
  if (want.kind === "connect" && !(r.userId && want.userId && r.userId.length === want.userId.length && timingSafeEqual(Buffer.from(r.userId), Buffer.from(want.userId)))) return null;
  return { id: r.id, kind: r.kind, userId: r.userId, installationId: num(r.installationId) };
}

/** Records which installation GitHub sent back on an unused `connect` state (before the identity leg). */
export async function noteClaimStateInstallation(db: Pick<Db, "update">, secret: string, installationId: number, now = new Date()): Promise<boolean> {
  const out = await db
    .update(githubClaimStates)
    .set({ installationId })
    .where(and(eq(githubClaimStates.secretHash, hash(secret)), eq(githubClaimStates.kind, "connect"), isNull(githubClaimStates.usedAt), isNull(githubClaimStates.installationId), gt(githubClaimStates.expiresAt, now)))
    .returning({ id: githubClaimStates.id });
  return out.length === 1;
}
