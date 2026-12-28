import "server-only";
import { randomBytes, randomInt } from "node:crypto";
import { deviceCodes } from "@gustwork/db";
import { and, count, gt, lt } from "drizzle-orm";
import { ApiError } from "./api";
import { db } from "./db";
import { hashToken } from "./tokens";

export const DEVICE_CODE_TTL_MS = 10 * 60 * 1000;
/** No vowels or look-alike characters, so a code is easy to read aloud and never spells a word. */
const ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

export const newUserCode = () => {
  const c = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};

/** "bcdf ghjk", "BCDFGHJK" and "BCDF-GHJK" are the same code. */
export const normalizeUserCode = (code: string) => {
  const c = code.toUpperCase().replace(/[^A-Z]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
};

/** Per client address: this many new codes a minute. A login asks for one. */
export const DEVICE_CODES_PER_MINUTE = 10;
/** Across the install: this many codes waiting at once. Each lives ten minutes. */
export const MAX_PENDING_DEVICE_CODES = 500;

/**
 * A fixed-window counter per address, in this process. Several web processes each allow the limit;
 * the global cap below holds whatever the number of processes.
 */
const g = globalThis as unknown as { __gustworkDeviceRate?: Map<string, { windowStart: number; n: number }> };
export function allowDeviceCode(key: string, now = Date.now()): boolean {
  const hits = (g.__gustworkDeviceRate ??= new Map());
  if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.windowStart >= 60_000) hits.delete(k);
  const h = hits.get(key);
  if (!h || now - h.windowStart >= 60_000) {
    hits.set(key, { windowStart: now, n: 1 });
    return true;
  }
  h.n++;
  return h.n <= DEVICE_CODES_PER_MINUTE;
}

/**
 * Step 1 of `gustwork login`. Anyone can ask, so: expired codes are deleted on the way in, each
 * address gets a few codes a minute (`clientKey`: the client address, or "unknown"), and no more
 * than MAX_PENDING_DEVICE_CODES may wait at once. The table never grows past that.
 */
export async function createDeviceCode(clientName: string, clientKey: string) {
  if (!allowDeviceCode(clientKey)) throw new ApiError(429, "Too many login attempts from this address. Wait a minute and run gustwork login again.", "rate_limited");
  const now = new Date();
  await db.delete(deviceCodes).where(lt(deviceCodes.expiresAt, now));
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(deviceCodes).where(and(gt(deviceCodes.expiresAt, now)));
  if (n >= MAX_PENDING_DEVICE_CODES) throw new ApiError(429, "Too many logins are waiting to be approved. Try again in a few minutes.", "rate_limited");
  const deviceCode = randomBytes(32).toString("base64url");
  const userCode = newUserCode();
  const expiresAt = new Date(now.getTime() + DEVICE_CODE_TTL_MS);
  await db.insert(deviceCodes).values({ deviceCodeHash: hashToken(deviceCode), userCode, clientName: clientName.slice(0, 60) || "gustwork CLI", expiresAt });
  return { deviceCode, userCode, expiresAt };
}
