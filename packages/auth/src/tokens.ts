import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

/** 256 random bits, URL-safe. Used for session cookies and sign-in links. */
export const randomToken = () => randomBytes(32).toString("base64url");

/** Tokens and codes are stored as SHA-256 only, so a database dump signs nobody in. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** "048213": the code sent with a sign-in link, for signing in on another device. */
export const sixDigitCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** "4821-7730": the setup code printed to the server log on a fresh install. */
export const setupCode = () => `${String(randomInt(0, 10_000)).padStart(4, "0")}-${String(randomInt(0, 10_000)).padStart(4, "0")}`;

/** Keeps only digits, so "4821 7730", "48217730" and "4821-7730" all match. */
export const normalizeCode = (code: string) => code.replace(/\D/g, "");

export const normalizeEmail = (email: string) => email.trim().toLowerCase();
