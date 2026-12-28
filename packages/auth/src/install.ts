import { isHosted, organizations, setupCodes, users, type ResolveKind } from "@gustwork/db";
import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import type { AuthDb } from "./db";
import { createFirstTeam } from "./first-team";
import { DEFAULT_SESSION_DAYS, normalizeBaseUrl, SETUP_CODE_HOURS } from "./policy";
import { wrongCodeLimit } from "./throttle";
import { hashToken, normalizeCode, normalizeEmail, setupCode } from "./tokens";

/**
 * First-run setup. A fresh install can only be claimed with the one-time code printed to the
 * server log (or by setting GUSTWORK_OWNER_EMAIL), so nobody who merely reaches the URL first can
 * make themselves owner.
 */

/**
 * The resolver (docs/hosted.md section 1): the organization `key` belongs to, found by a
 * SECURITY DEFINER function, so it works before the connection is scoped to anyone.
 */
export async function resolveOrganization(db: AuthDb, kind: ResolveKind, key: string): Promise<string | null> {
  const res = (await db.execute(sql`select organization_id from gustwork_resolve(${kind}, ${key})`)) as unknown as { rows: { organization_id: string }[] };
  return res.rows[0]?.organization_id ?? null;
}

/** A self-hosted install's organization: the only one there is (null before first-run setup, and on hosted). */
export async function installOrganization(db: AuthDb): Promise<string | null> {
  return isHosted() ? null : resolveOrganization(db, "sole", "");
}

/** The organization with this id, read through `db` (which must be scoped to it, or unscoped). */
export async function organizationRow(db: AuthDb, id: string | null | undefined) {
  if (!id) return null;
  const [org] = await db.select().from(organizations).where(eq(organizations.id, id));
  return org ?? null;
}

/** First-run setup has finished for this organization (by default, the install's only one). */
export async function isSetUp(db: AuthDb, organizationId?: string | null): Promise<boolean> {
  const id = organizationId === undefined ? await installOrganization(db) : organizationId;
  if (!id) return false;
  // Scoped to `id` for this transaction only: `db` may be unscoped (first run, the setup page), and
  // on a connection row-level security applies to, an unscoped read of organizations finds nothing.
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('gustwork.organization_id', ${id}, true)`);
    return Boolean((await organizationRow(tx as AuthDb, id))?.setupCompletedAt);
  });
}

/** Issues a new setup code and returns it in plain text, for the server log. Earlier unexpired codes keep working. */
export async function issueSetupCode(db: AuthDb, now = new Date()): Promise<string> {
  const code = setupCode();
  await db.delete(setupCodes).where(lte(setupCodes.expiresAt, now));
  await db.insert(setupCodes).values({ codeHash: hashToken(normalizeCode(code)), expiresAt: new Date(now.getTime() + SETUP_CODE_HOURS * 3_600_000) });
  return code;
}

/**
 * Wrong setup codes: 10 a minute per client address, 100 in total (`wrongCodeLimit`). The code has
 * 10^8 values and lives 24 hours, so guessing it has a 1-in-7000 chance at best from one address,
 * and 1 in 700 from any number of them.
 */
const wrongCodes = wrongCodeLimit();
/** For tests. */
export const resetSetupThrottle = () => wrongCodes.reset();

export type SetupCodeCheck = "ok" | "invalid" | "throttled" | "already_set_up";

/** `from`: the client's address, or null when it isn't known. */
export async function checkSetupCode(db: AuthDb, code: string, from: string | null = null, now = new Date()): Promise<SetupCodeCheck> {
  // Hosted organizations are made by sign-up; there is no install to claim.
  if (isHosted() || (await isSetUp(db))) return "already_set_up";
  if (!wrongCodes.take(from, now.getTime())) return "throttled";
  const digits = normalizeCode(code);
  const [row] = digits.length === 8 ? await db.select({ id: setupCodes.id }).from(setupCodes).where(and(eq(setupCodes.codeHash, hashToken(digits)), gt(setupCodes.expiresAt, now))) : [];
  if (!row) return "invalid";
  wrongCodes.giveBack(from);
  return "ok";
}

export interface SetupInput {
  ownerName: string;
  ownerEmail: string;
  orgName: string;
  baseUrl: string;
}

export type SetupResult = { ok: true; userId: string; organizationId: string } | { ok: false; error: SetupCodeCheck | "invalid_input"; message: string };

const MESSAGES: Record<Exclude<SetupCodeCheck, "ok"> | "invalid_input", string> = {
  invalid: "That setup code isn't right. Check the server log for the latest one.",
  throttled: "Too many wrong codes. Wait a minute and try again.",
  already_set_up: "Gustwork is already set up. Sign in instead.",
  invalid_input: "Fill in every field.",
};

export function validateSetupInput(input: SetupInput): string | null {
  if (!input.ownerName.trim() || !input.orgName.trim()) return "Fill in every field.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.ownerEmail.trim())) return `"${input.ownerEmail.trim()}" isn't an email address.`;
  if (!normalizeBaseUrl(input.baseUrl)) return "The Gustwork URL must start with https:// or http://.";
  return null;
}

/** Claims the install with a setup code: creates (or, for installs from before sign-in, takes over) the organization and its owner. */
export async function completeSetup(db: AuthDb, code: string, input: SetupInput, from: string | null = null, now = new Date()): Promise<SetupResult> {
  const invalid = validateSetupInput(input);
  if (invalid) return { ok: false, error: "invalid_input", message: invalid };
  const check = await checkSetupCode(db, code, from, now);
  if (check !== "ok") return { ok: false, error: check, message: MESSAGES[check] };
  const result = await claim(db, input, now, normalizeCode(code));
  return result ?? { ok: false, error: "already_set_up", message: MESSAGES.already_set_up };
}

/**
 * Automated installs: GUSTWORK_OWNER_EMAIL sets the owner without a setup code, since whoever
 * controls the server's environment already controls the install. Returns null when already set up.
 */
export async function setupFromEnvironment(db: AuthDb, input: SetupInput, now = new Date()) {
  if (isHosted()) return null;
  if (validateSetupInput(input)) throw new Error(`Can't set up from the environment: ${validateSetupInput(input)}`);
  return claim(db, input, now, null);
}

async function claim(db: AuthDb, input: SetupInput, now: Date, code: string | null): Promise<{ ok: true; userId: string; organizationId: string } | null> {
  const email = normalizeEmail(input.ownerEmail);
  return db.transaction(async (tx) => {
    // One setup at a time, across every web process.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('gustwork-setup'))`);
    // The install's organization: there is one already on installs from before sign-in.
    let orgId = await resolveOrganization(tx as AuthDb, "sole", "");
    const created = !orgId;
    if (!orgId) {
      const made = (await tx.execute(sql`select gustwork_create_organization(${input.orgName.trim()}) as id`)) as unknown as { rows: { id: string }[] };
      orgId = made.rows[0]!.id;
    }
    // Scope the rest of this transaction to it (the request had no organization to scope to yet).
    await tx.execute(sql`select set_config('gustwork.organization_id', ${orgId}, true)`);
    const org = await organizationRow(tx as AuthDb, orgId);
    if (!org || org.setupCompletedAt) return null;
    if (code) {
      const [valid] = await tx.select({ id: setupCodes.id }).from(setupCodes).where(and(eq(setupCodes.codeHash, hashToken(code)), gt(setupCodes.expiresAt, now)));
      if (!valid) return null;
    }
    const fields = { name: input.orgName.trim(), baseUrl: normalizeBaseUrl(input.baseUrl), setupCompletedAt: now };
    await tx.update(organizations).set(created ? { ...fields, sessionDays: DEFAULT_SESSION_DAYS } : fields).where(eq(organizations.id, orgId));

    // Reuse the person with this email, else the first owner (installs from before sign-in had a placeholder "Owner").
    const [sameEmail] = await tx.select().from(users).where(and(eq(users.organizationId, orgId), sql`lower(${users.email}) = ${email}`));
    const [firstOwner] = await tx.select().from(users).where(and(eq(users.organizationId, orgId), eq(users.role, "owner"), eq(users.status, "active"))).orderBy(asc(users.createdAt)).limit(1);
    const existing = sameEmail ?? firstOwner;
    const owner = { name: input.ownerName.trim(), email, role: "owner", status: "active" as const, removedAt: null, removedBy: null };
    const [user] = existing
      ? await tx.update(users).set(owner).where(eq(users.id, existing.id)).returning()
      : await tx.insert(users).values({ ...owner, organizationId: orgId }).returning();
    await createFirstTeam(tx as AuthDb, orgId, fields.name, user!.id);
    await tx.delete(setupCodes);
    return { ok: true as const, userId: user!.id, organizationId: orgId };
  });
}
