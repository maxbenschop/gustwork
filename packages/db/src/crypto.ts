import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

type Env = Record<string, string | undefined>;

function parse(raw: string, name: string): Buffer {
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error(`${name} must be 32 bytes, base64-encoded`);
  return k;
}

/**
 * The install's secret keys. Everything is written with `primary` (GUSTWORK_SECRET_KEY); `all`
 * also holds the keys that are only read with, so the key can be rotated on a running install
 * (docs/security.md, "Rotating keys"):
 *
 * - GUSTWORK_SECRET_KEY_NEXT: the key about to become GUSTWORK_SECRET_KEY. Every process learns
 *   it before any process writes with it.
 * - GUSTWORK_SECRET_KEY_PREVIOUS: the key (or keys, comma-separated) GUSTWORK_SECRET_KEY replaced,
 *   until `gustwork secrets rotate` has moved everything off it.
 */
export function secretKeys(env: Env = process.env): { primary: Buffer; all: Buffer[] } {
  const raw = env.GUSTWORK_SECRET_KEY;
  if (!raw) throw new Error("GUSTWORK_SECRET_KEY is not set (generate one with: openssl rand -base64 32)");
  const primary = parse(raw, "GUSTWORK_SECRET_KEY");
  const all = [primary];
  const add = (value: string | undefined, name: string) => {
    for (const part of (value ?? "").split(/[\s,]+/).filter(Boolean)) {
      const k = parse(part, name);
      if (!all.some((have) => have.equals(k))) all.push(k);
    }
  };
  add(env.GUSTWORK_SECRET_KEY_NEXT, "GUSTWORK_SECRET_KEY_NEXT");
  add(env.GUSTWORK_SECRET_KEY_PREVIOUS, "GUSTWORK_SECRET_KEY_PREVIOUS");
  return { primary, all };
}

function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

function open(key: Buffer, payload: string): string {
  const buf = Buffer.from(payload, "base64");
  const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}

/** AES-256-GCM with GUSTWORK_SECRET_KEY. Output: base64(iv | tag | ciphertext). */
export function encryptSecret(plain: string): string {
  return seal(secretKeys().primary, plain);
}

/**
 * What people read about a secret that was saved with another GUSTWORK_SECRET_KEY: the same in a run,
 * in "Test connection" and in the doctor (gustwork#410).
 */
export const WRONG_SECRET_KEY = {
  problem: "can't be decrypted with this install's GUSTWORK_SECRET_KEY",
  fix: 'Set the old GUSTWORK_SECRET_KEY as GUSTWORK_SECRET_KEY_PREVIOUS, restart and run `gustwork secrets rotate`, or enter the secrets saved with it again (docs/security.md, "Rotating keys").',
} as const;

/** None of this install's secret keys opens a value. Node only says "unable to authenticate data". */
export class WrongSecretKeyError extends Error {
  override name = "WrongSecretKeyError";
  constructor(what = "A stored secret") {
    super(`${what} ${WRONG_SECRET_KEY.problem}. ${WRONG_SECRET_KEY.fix}`);
  }
}

/** Decrypts with GUSTWORK_SECRET_KEY, or with a key that is being rotated in or out. */
export function decryptSecret(payload: string): string {
  for (const key of secretKeys().all) {
    try {
      return open(key, payload);
    } catch {
      // not this key
    }
  }
  throw new WrongSecretKeyError();
}

/** Whether a value in the old format (no data key) is already under GUSTWORK_SECRET_KEY itself. */
export function underPrimaryKey(payload: string): boolean {
  try {
    open(secretKeys().primary, payload);
    return true;
  } catch {
    return false;
  }
}

/** The install's secret key, for deriving other keys from it (never use it directly for a second purpose). */
export const secretKey = (): Buffer => secretKeys().primary;
