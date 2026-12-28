import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { inviteEmail } from "@gustwork/auth";
import { baseUrl, mailer, smtpConfigured } from "./sign-in";

/** Invitations expire after seven days; "Resend" issues a new link with a new expiry. */
export const INVITE_TTL_MS = 7 * 86_400_000;

export const newToken = () => randomBytes(24).toString("base64url");
/** Only this hash is stored for email invitations, so a database dump holds no working links. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * An email invitation has two secrets (gustwork#446). `mailed` is only in the email, so whoever has it
 * reads the invited person's mail, and it signs them in. `token` is the link's own, made from `mailed`:
 * whoever sent the invitation can copy that link, and can't work out the other from it.
 */
export function newInvite(): { token: string; mailed: string } {
  const mailed = newToken();
  return { token: linkToken(mailed), mailed };
}
const linkToken = (mailed: string) => createHash("sha256").update(`invite:${mailed}`).digest("base64url");
/** Whether the invitation `token` was opened with the link from its email. */
export const cameByEmail = (token: string, mailed: string) => linkToken(mailed) === token;

export const invitePath = (token: string, mailed = "") => `/invite/${token}${mailed && `?mail=${mailed}`}`;
export const joinPath = (token: string) => `/join/${token}`;

/**
 * Whether invitations go out by email (gustwork#235): when a mail server is set up, in the server's
 * environment or on Admin → Security. Without one, invites are links the inviter copies.
 */
export const emailConfigured = smtpConfigured;

/**
 * Emails one invitation. Returns whether it went out; a failure is logged and the inviter still
 * has the link to copy, so it never fails the invitation itself.
 */
export async function emailInvite(org: { name: string; baseUrl: string | null }, inviter: string, email: string, path: string): Promise<boolean> {
  try {
    await mailer().send({ to: email, ...inviteEmail({ orgName: org.name, inviter, link: `${await baseUrl(org)}${path}`, days: INVITE_TTL_MS / 86_400_000 }) });
    return true;
  } catch (e) {
    console.error(`[gustwork] Couldn't send the invitation to ${email}: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** How many invitations go out at once: enough that a slow mail server doesn't add up per address. */
const INVITE_SENDS_AT_ONCE = 5;

/**
 * Emails several invitations, a few at a time, so inviting many people takes about as long as one
 * send (each send has its own timeout in `sendMail`). Returns whether each went out, in order.
 */
export async function emailInvites(org: { name: string; baseUrl: string | null }, inviter: string, invites: { email: string; path: string }[]): Promise<boolean[]> {
  const sent: boolean[] = new Array(invites.length);
  let next = 0;
  const worker = async () => {
    while (next < invites.length) {
      const i = next++;
      sent[i] = await emailInvite(org, inviter, invites[i]!.email, invites[i]!.path);
    }
  };
  await Promise.all(Array.from({ length: Math.min(INVITE_SENDS_AT_ONCE, invites.length) }, worker));
  return sent;
}

export type InviteState = "pending" | "expired" | "accepted" | "revoked";

export function inviteState(i: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now = Date.now()): InviteState {
  if (i.acceptedAt) return "accepted";
  if (i.revokedAt) return "revoked";
  return i.expiresAt.getTime() < now ? "expired" : "pending";
}
