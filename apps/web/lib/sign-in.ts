import "server-only";
import { normalizeBaseUrl, type Mailer } from "@gustwork/auth";
import type { EffectiveSmtp } from "@gustwork/core";
import { smtpSettings } from "@gustwork/db";
import { sendMail, smtpFor } from "@gustwork/notify/smtp";
import { headers } from "next/headers";
import { cache } from "react";
import { db } from "./db";

/**
 * How this install can sign people in by email: GUSTWORK_SMTP_URL when the server's environment
 * sets it, else the mail server the owner saved on Admin → Security (gustwork#235). Read on every
 * request, so a change there needs no restart. `db` is scoped to the request's organization.
 */

/** Whether email can go out: cheap, it never opens the saved password. */
export const smtpConfigured = cache(async (): Promise<boolean> => {
  if (process.env.GUSTWORK_SMTP_URL?.trim()) return true;
  const [row] = await db.select({ id: smtpSettings.id }).from(smtpSettings).limit(1);
  return Boolean(row);
});

/** The settings in use, with the password opened. Only for sending and the settings page. */
export const smtpInUse = (): Promise<EffectiveSmtp | null> => smtpFor(db);

/** Without SMTP in development, sign-in emails are printed to the server log instead. */
export const mailToLog = async () => !(await smtpConfigured()) && process.env.NODE_ENV !== "production";

export const emailSignInAvailable = async () => (await smtpConfigured()) || (await mailToLog());

export function mailer(): Mailer {
  return {
    async send(m) {
      const smtp = await smtpInUse();
      if (smtp) return sendMail(smtp, m);
      console.log(`\n[gustwork] Email to ${m.to} (not sent: no mail server is set up)\nSubject: ${m.subject}\n\n${m.text}\n`);
    },
  };
}

/** The URL this request came in on, honouring a reverse proxy's X-Forwarded-* headers. */
export async function detectedBaseUrl(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return normalizeBaseUrl(`${proto.split(",")[0]!.trim()}://${host.split(",")[0]!.trim()}`) ?? "http://localhost:3000";
}

/** Where people reach Gustwork: set during setup, else GUSTWORK_URL, else this request's URL. Links in emails and the OIDC redirect use it. */
export async function baseUrl(org?: { baseUrl: string | null } | null): Promise<string> {
  return org?.baseUrl ?? (normalizeBaseUrl(process.env.GUSTWORK_URL ?? "") || (await detectedBaseUrl()));
}

/** Session cookies are Secure whenever Gustwork is served over https. */
export async function cookieSecure(org?: { baseUrl: string | null } | null) {
  return (await baseUrl(org)).startsWith("https://");
}

const LOOPBACK = /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/;

/**
 * Whether `address` is https while the browser has this page open over plain http: saving it makes
 * session cookies Secure, and browsers drop those over http. If https doesn't work yet, nobody can
 * sign in any more, not even with a link from the server, so both forms that save an address
 * refuse it (gustwork#411). Over https, the request itself is the proof that https works.
 *
 * The browser's Origin header decides, not X-Forwarded-Proto: a proxy that leaves that out makes
 * https look like http. Browsers keep Secure cookies on this machine's own names over http too.
 */
export async function wouldLockOut(address: string): Promise<boolean> {
  const origin = (await headers()).get("origin");
  return address.startsWith("https://") && Boolean(origin?.startsWith("http://")) && !LOOPBACK.test(new URL(origin!).hostname);
}

/** Set by the OIDC callback when a sign-in fails; the sign-in page shows it. Short-lived. */
export const SIGN_IN_ERROR_COOKIE = "gustwork_sign_in_error";

/** Holds the OIDC state, nonce and PKCE verifier (encrypted) while the browser is at the identity provider. */
export const OIDC_COOKIE = "gustwork_oidc";

export const oidcRedirectUri = (base: string) => `${base}/auth/oidc/callback`;

/** Holds the SAML request id (encrypted) while the browser is at the identity provider. */
export const SAML_COOKIE = "gustwork_saml";
