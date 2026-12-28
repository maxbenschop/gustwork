import { passkeys, users } from "@gustwork/db";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { and, asc, count, eq } from "drizzle-orm";
import type { AuthDb } from "./db";

/**
 * Passkeys (WebAuthn), the sign-in for installs without an identity provider (decision 2,
 * docs/sign-in.md). The browser's authenticator makes a key pair per site; Gustwork stores only
 * the public key and checks a signature over a fresh challenge at each sign-in.
 *
 * - The relying party is the host of the organization's Gustwork URL, so a passkey made on
 *   https://gustwork.acme.com works only there. Browsers allow WebAuthn on https, and on
 *   http://localhost for development; anywhere else passkeys are unavailable.
 * - Passkeys are discoverable ("resident") and need user verification (a fingerprint, face or
 *   device PIN), so one tap signs in without typing an email address, and a stolen security key
 *   alone isn't enough.
 * - Challenges are made here and kept by the caller (an httpOnly cookie, used once). Verifying
 *   checks the challenge, the origin, the relying party id, user verification, the signature and
 *   the signature counter.
 */

export type * from "./webauthn-types";

/** How long the browser prompt waits, and how long a challenge stays usable. */
export const PASSKEY_CHALLENGE_MINUTES = 5;
/** Passkeys one person can keep. Enough for every device and a spare security key. */
export const MAX_PASSKEYS = 10;
const NAME_MAX = 60;

export interface RelyingParty {
  /** The host, e.g. gustwork.acme.com. */
  id: string;
  /** Shown by some authenticators: the organization's name. */
  name: string;
  /** https://gustwork.acme.com (with the port, if any). */
  origin: string;
}

const isLocalhost = (host: string) => host === "localhost" || host.endsWith(".localhost");

/**
 * The relying party for a Gustwork URL, or null where browsers refuse WebAuthn: plain http (except
 * localhost) and IP addresses.
 */
export function relyingParty(baseUrl: string | null | undefined, orgName: string): RelyingParty | null {
  if (!baseUrl) return null;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost(host))) return null;
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return null;
  return { id: host, name: orgName.slice(0, 64) || "Gustwork", origin: url.origin };
}

/** WebAuthn's user handle: the 16 bytes of the person's id. Never their email. */
export const userHandle = (userId: string) => new Uint8Array(Buffer.from(userId.replace(/-/g, ""), "hex"));
const handleToUserId = (handle: string): string | null => {
  const hex = Buffer.from(handle, "base64url").toString("hex");
  return hex.length === 32 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : null;
};

export const cleanPasskeyName = (name: string | null | undefined, fallback = "Passkey") => (name ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, NAME_MAX) || fallback;

/** What the browser needs to make a new passkey for this person. Their existing passkeys are excluded, so one device isn't added twice. */
export async function passkeyRegistrationOptions(db: AuthDb, rp: RelyingParty, user: { id: string; name: string; email: string }): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const existing = await db.select({ id: passkeys.credentialId, transports: passkeys.transports }).from(passkeys).where(eq(passkeys.userId, user.id));
  return generateRegistrationOptions({
    rpName: rp.name,
    rpID: rp.id,
    userName: user.email,
    userDisplayName: user.name,
    userID: userHandle(user.id),
    attestationType: "none",
    timeout: PASSKEY_CHALLENGE_MINUTES * 60_000,
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export type RegisterResult = { ok: true; id: string; name: string } | { ok: false; error: string };

/** Checks what the browser made against the challenge it was given, and stores the public key. */
export async function registerPasskey(
  db: AuthDb,
  rp: RelyingParty,
  user: { id: string; organizationId: string },
  input: { response: RegistrationResponseJSON; expectedChallenge: string | null | undefined; name?: string | null },
  now = new Date(),
): Promise<RegisterResult> {
  if (!input.expectedChallenge) return { ok: false, error: "This passkey prompt expired. Try again." };
  let info;
  try {
    const v = await verifyRegistrationResponse({ response: input.response, expectedChallenge: input.expectedChallenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true });
    if (!v.verified) return { ok: false, error: "Your device didn't confirm the passkey. Try again." };
    info = v.registrationInfo;
  } catch {
    return { ok: false, error: "Your device didn't confirm the passkey. Try again." };
  }
  const [mine] = await db.select({ n: count() }).from(passkeys).where(eq(passkeys.userId, user.id));
  if ((mine?.n ?? 0) >= MAX_PASSKEYS) return { ok: false, error: `You already have ${MAX_PASSKEYS} passkeys. Remove one you no longer use first.` };
  const name = cleanPasskeyName(input.name);
  const [row] = await db
    .insert(passkeys)
    .values({
      organizationId: user.organizationId,
      userId: user.id,
      credentialId: info.credential.id,
      publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
      counter: info.credential.counter,
      transports: (info.credential.transports ?? []).slice(0, 8),
      name,
      backedUp: info.credentialBackedUp,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: passkeys.id });
  if (!row) return { ok: false, error: "This passkey is already added." };
  return { ok: true, id: row.id, name };
}

/** A sign-in challenge. No allow-list: the browser offers the passkeys it has for this site. */
export function passkeySignInOptions(rp: RelyingParty): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({ rpID: rp.id, userVerification: "required", timeout: PASSKEY_CHALLENGE_MINUTES * 60_000 });
}

export type PasskeySignIn =
  | { ok: true; userId: string; passkeyId: string }
  /** unknown: no active member in this organization has that passkey. invalid: the signature, challenge or origin didn't check out. cloned: the counter went backwards. */
  | { ok: false; reason: "unknown" | "invalid" | "cloned"; userId?: string };

/**
 * Who a passkey assertion signs in, in the organization `db` is scoped to (and `organizationId`).
 * Updates the passkey's counter and last use in the same statement that checks the old counter,
 * so the same assertion can't be used twice by two requests racing.
 */
export async function verifyPasskeySignIn(
  db: AuthDb,
  organizationId: string,
  rp: RelyingParty,
  input: { response: AuthenticationResponseJSON; expectedChallenge: string | null | undefined },
  now = new Date(),
): Promise<PasskeySignIn> {
  const credentialId = input.response?.id;
  if (!input.expectedChallenge || typeof credentialId !== "string" || !credentialId || credentialId.length > 1400) return { ok: false, reason: "invalid" };
  const [key] = await db
    .select({ id: passkeys.id, userId: passkeys.userId, publicKey: passkeys.publicKey, counter: passkeys.counter, transports: passkeys.transports })
    .from(passkeys)
    .innerJoin(users, eq(users.id, passkeys.userId))
    .where(and(eq(passkeys.credentialId, credentialId), eq(passkeys.organizationId, organizationId), eq(users.organizationId, organizationId), eq(users.status, "active")));
  if (!key) return { ok: false, reason: "unknown" };
  // A discoverable passkey names its person; it must be the one the passkey was made for.
  const handle = input.response.response?.userHandle;
  if (handle && handleToUserId(handle) !== key.userId) return { ok: false, reason: "invalid", userId: key.userId };
  let newCounter: number;
  try {
    const v = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
      credential: { id: credentialId, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: key.counter, transports: key.transports },
    });
    if (!v.verified) return { ok: false, reason: "invalid", userId: key.userId };
    newCounter = v.authenticationInfo.newCounter;
  } catch (e) {
    return { ok: false, reason: e instanceof Error && /counter/i.test(e.message) ? "cloned" : "invalid", userId: key.userId };
  }
  const [used] = await db
    .update(passkeys)
    .set({ counter: newCounter, lastUsedAt: now })
    .where(and(eq(passkeys.id, key.id), eq(passkeys.counter, key.counter)))
    .returning({ id: passkeys.id });
  // Synced passkeys always report 0, so a race on those can't be told apart here; the challenge
  // cookie is single use for that. A counting key that lost the race was used twice.
  if (!used && newCounter > 0) return { ok: false, reason: "invalid", userId: key.userId };
  return { ok: true, userId: key.userId, passkeyId: key.id };
}

export interface PasskeySummary {
  id: string;
  name: string;
  backedUp: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export function listPasskeys(db: AuthDb, userId: string): Promise<PasskeySummary[]> {
  return db
    .select({ id: passkeys.id, name: passkeys.name, backedUp: passkeys.backedUp, createdAt: passkeys.createdAt, lastUsedAt: passkeys.lastUsedAt })
    .from(passkeys)
    .where(eq(passkeys.userId, userId))
    .orderBy(asc(passkeys.createdAt));
}

/** Renames one of this person's passkeys. Returns the old name, or null when it isn't theirs. */
export async function renamePasskey(db: AuthDb, userId: string, passkeyId: string, name: string): Promise<{ before: string; after: string } | null> {
  const after = cleanPasskeyName(name, "");
  if (!after) return null;
  const [before] = await db.select({ name: passkeys.name }).from(passkeys).where(and(eq(passkeys.id, passkeyId), eq(passkeys.userId, userId)));
  if (!before) return null;
  await db.update(passkeys).set({ name: after }).where(and(eq(passkeys.id, passkeyId), eq(passkeys.userId, userId)));
  return { before: before.name, after };
}

/** Removes one of this person's passkeys. Returns its name, or null when it isn't theirs. */
export async function removePasskey(db: AuthDb, userId: string, passkeyId: string): Promise<string | null> {
  const [row] = await db.delete(passkeys).where(and(eq(passkeys.id, passkeyId), eq(passkeys.userId, userId))).returning({ name: passkeys.name });
  return row?.name ?? null;
}

/** Removes every passkey this person has. Returns how many. */
export async function removeAllPasskeys(db: AuthDb, userId: string): Promise<number> {
  return (await db.delete(passkeys).where(eq(passkeys.userId, userId)).returning({ id: passkeys.id })).length;
}

/** Whether anyone in the organization has a passkey: the sign-in page offers the button only then. */
export async function organizationHasPasskeys(db: AuthDb, organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: passkeys.id })
    .from(passkeys)
    .innerJoin(users, eq(users.id, passkeys.userId))
    .where(and(eq(passkeys.organizationId, organizationId), eq(users.status, "active")))
    .limit(1);
  return Boolean(row);
}
