import { createHash, randomBytes } from "node:crypto";

/**
 * Credentials for one connection to a sandbox. The web app creates one after
 * its permission check and stores only the hash; the person's browser or SSH
 * client presents the token to the worker, which looks the hash up.
 *
 * Tokens are lowercase hex so one works as an SSH user name.
 */
export function newAttachToken(): { token: string; hash: string } {
  const token = randomBytes(20).toString("hex");
  return { token, hash: hashAttachToken(token) };
}

export const hashAttachToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const looksLikeAttachToken = (s: string) => /^[0-9a-f]{40}$/.test(s);

/** How long a credential may be used to open a connection. An open connection outlives it. */
export const TERMINAL_TOKEN_TTL_MS = 60_000;
export const SSH_TOKEN_TTL_MS = 15 * 60_000;
