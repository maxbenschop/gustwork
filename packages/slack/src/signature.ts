import { createHmac, timingSafeEqual } from "node:crypto";

/** Requests older than this are refused, so a captured request can't be replayed later. */
const MAX_AGE_SECONDS = 5 * 60;

/**
 * Checks Slack's request signature (https://api.slack.com/authentication/verifying-requests-from-slack):
 * HMAC-SHA256 over `v0:<timestamp>:<raw body>` with the app's signing secret.
 */
export function verifySlackSignature(input: {
  signingSecret: string;
  body: string;
  timestamp: string | null;
  signature: string | null;
  now?: number;
}): boolean {
  const { signingSecret, body, timestamp, signature } = input;
  if (!signingSecret || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const now = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(now - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const expected = `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Signs a body the way Slack does. For tests and local tooling. */
export function signSlackRequest(signingSecret: string, body: string, timestamp: string): string {
  return `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}
