import { domainToASCII } from "node:url";
import { verifiedDomains } from "@gustwork/db";
import { and, eq, isNotNull } from "drizzle-orm";
import type { AuthDb } from "./db";
import { randomToken } from "./tokens";

/**
 * Verified domains (docs/sign-in.md): an organization proves it owns an email domain with a DNS TXT
 * record, then can require single sign-on for everyone at that domain (and its subdomains).
 */

export const CHALLENGE_LABEL = "_gustwork-challenge";
const VALUE_PREFIX = "gustwork-verification=";

/**
 * Domains anyone can get an address at. Verifying one would let an organization lock strangers out, and an
 * invite link open to one lets strangers in.
 */
const SHARED_MAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com", "aol.com", "gmx.com", "mail.com", "yandex.com"]);

/** Whether anyone can get an address at this domain, so it says nothing about who somebody works for. */
export const isSharedMail = (domain: string) => SHARED_MAIL.has(domain.trim().toLowerCase().replace(/\.$/, ""));

/** "@Acme.COM", "acme.com." and "acme.com" are the same domain; null when it isn't one, with the reason. */
export function normalizeDomain(input: string): { ok: true; domain: string } | { ok: false; reason: string } {
  const raw = input.trim().replace(/^.*@/, "").replace(/\.$/, "").toLowerCase();
  if (!raw) return { ok: false, reason: "Enter a domain, like acme.com." };
  // domainToASCII parses a URL host and drops the rest ("acme.com/x" → "acme.com"): refuse URL syntax first.
  if (/[\s/\\:?#@[\]%]/.test(raw)) return { ok: false, reason: `${raw} isn't a domain name.` };
  const ascii = domainToASCII(raw);
  if (!ascii || ascii.length > 253) return { ok: false, reason: `${raw} isn't a domain name.` };
  const labels = ascii.split(".");
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return { ok: false, reason: `${raw} isn't a domain name.` };
  if (/^\d+$/.test(labels.at(-1)!)) return { ok: false, reason: "Enter a domain name, not an IP address." };
  if (isSharedMail(ascii)) return { ok: false, reason: `${ascii} is a public email service. Verify your organization's own domain.` };
  return { ok: true, domain: ascii };
}

export const newDomainToken = () => randomToken().slice(0, 32);

/** The TXT record that proves ownership. */
export const verificationRecord = (domain: string, token: string) => ({ name: `${CHALLENGE_LABEL}.${domain}`, value: `${VALUE_PREFIX}${token}` });

/** Whether TXT records (as `dns.resolveTxt` returns them: chunks per record) contain the token. */
export function txtProves(records: readonly (readonly string[])[], token: string): boolean {
  return records.some((chunks) => chunks.join("").trim() === `${VALUE_PREFIX}${token}`);
}

export const emailDomain = (email: string) => email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase().replace(/\.$/, "");

/** `sub.acme.com` is covered by `acme.com`. */
export const domainCovers = (verified: string, domain: string) => domain === verified || domain.endsWith(`.${verified}`);

/**
 * The verified domain that requires single sign-on for this address, or null. Email links are
 * refused for it, except an owner's break-glass sign-in.
 */
export async function ssoRequiredDomain(db: AuthDb, organizationId: string, email: string): Promise<string | null> {
  const domain = emailDomain(email);
  if (!domain) return null;
  const rows = await db
    .select({ domain: verifiedDomains.domain })
    .from(verifiedDomains)
    .where(and(eq(verifiedDomains.organizationId, organizationId), isNotNull(verifiedDomains.verifiedAt), eq(verifiedDomains.requireSso, true)));
  return rows.find((r) => domainCovers(r.domain, domain))?.domain ?? null;
}

/**
 * Whether the organization requires single sign-on for any verified domain. The sign-in page then
 * hides passkeys and "Sign in with GitHub"; the sign-in itself still refuses them for people at
 * such a domain (owners excepted: break-glass), whichever page they came from.
 */
export async function ssoEnforced(db: AuthDb, organizationId: string): Promise<boolean> {
  const [row] = await db
    .select({ domain: verifiedDomains.domain })
    .from(verifiedDomains)
    .where(and(eq(verifiedDomains.organizationId, organizationId), isNotNull(verifiedDomains.verifiedAt), eq(verifiedDomains.requireSso, true)))
    .limit(1);
  return Boolean(row);
}
