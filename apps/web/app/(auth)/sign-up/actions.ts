"use server";

import { completeSignUp, issueServerSignInLink, requestSignUp, SIGNUP_CODE_MINUTES, signUpEmail, type SignUpProof } from "@gustwork/auth";
import { hostedTerms, isHosted, withOrganization } from "@gustwork/db";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { audit } from "@/lib/audit";
import { activeMember } from "@/lib/auth";
import { clientIpFrom, trustedProxies } from "@/lib/client-ip";
import { db, requestOrganizationId } from "@/lib/db";
import { isSignUpHost, organizationUrl, regionSignUpUrl, signUpBaseUrl, thisRegion } from "@/lib/hosted";
import { emailSignInAvailable, mailer } from "@/lib/sign-in";

/**
 * Hosted sign-up (HALL-49). Like sign-in, these run for people who aren't signed in, so none
 * checks a permission: the email code or link is the proof. They only work on the bare hosted
 * domain, which has no organization; anywhere else they are not found.
 */

const text = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();

export type SignUpState = { error?: string; field?: string; sent?: string; values?: Record<string, string> } | null;

async function onSignUpHost() {
  if (!isHosted() || (await requestOrganizationId()) || !isSignUpHost((await headers()).get("host"))) notFound();
}

const region = thisRegion;

/** Step 1: checks the form and emails a code and a link. Nothing is created yet. */
export async function startSignUp(_prev: SignUpState, fd: FormData): Promise<SignUpState> {
  await onSignUpHost();
  const values = { ownerName: text(fd, "ownerName"), email: text(fd, "email"), orgName: text(fd, "orgName"), slug: text(fd, "slug").toLowerCase() };
  // Another region is another deployment with its own database: send the sign-up there (docs/hosted.md section 6).
  const elsewhere = regionSignUpUrl(text(fd, "region"), values);
  if (elsewhere === undefined) return { values, field: "region", error: "Pick one of the regions listed." };
  if (elsewhere) redirect(elsewhere);
  // The terms and privacy policy, when configured (HALL-55): the form's checkbox must be ticked.
  const terms = hostedTerms();
  if (terms && fd.get("terms") !== "on") return { values, field: "terms", error: "Accept the terms of service and the privacy policy to create an organization." };
  if (!(await emailSignInAvailable())) return { values, error: "Sign-up needs email, and this Gustwork can't send any. Set GUSTWORK_SMTP_URL." };
  const h = await headers();
  const ip = clientIpFrom((n) => h.get(n), trustedProxies(process.env.GUSTWORK_TRUSTED_PROXIES));
  const r = await requestSignUp(db, values, { ip, termsVersion: terms?.version });
  if (!r.ok) return { values, field: r.field, error: r.message };
  const link = `${signUpBaseUrl()}/sign-up/verify?token=${r.token}`;
  try {
    await mailer().send({ to: r.email, ...signUpEmail({ orgName: values.orgName, slug: values.slug, link, code: r.code, minutes: SIGNUP_CODE_MINUTES }) });
  } catch (e) {
    console.error(`[gustwork] Couldn't send the sign-up email: ${e instanceof Error ? e.message : e}`);
    return { values, error: "Gustwork couldn't send the email. Try again in a minute." };
  }
  return { values, sent: r.email };
}

/** Step 2, on this device: the 6-digit code from the email. */
export async function verifySignUpCode(_prev: SignUpState, fd: FormData): Promise<SignUpState> {
  await onSignUpHost();
  const email = text(fd, "email");
  return finish({ email, code: text(fd, "code") }, { sent: email });
}

/** Step 2, from the emailed link: the "Create organization" button on the page it opens. */
export async function verifySignUpLink(token: string): Promise<SignUpState> {
  await onSignUpHost();
  return finish({ token }, {});
}

/**
 * Creates the organization and its owner, then sends the browser to the organization's own
 * address with a one-time sign-in link. The session cookie is set there, on that host only: this
 * host is the parent domain, and a cookie set here would be sent to every organization.
 */
async function finish(proof: SignUpProof, keep: SignUpState & object): Promise<SignUpState> {
  // From configuration, not the request: this address is stored and every later email link uses it.
  const base = signUpBaseUrl();
  const r = await completeSignUp(db, proof, { region: region(), orgUrl: (slug) => organizationUrl(base, slug) });
  if (!r.ok) return { ...keep, error: r.message };
  const orgUrl = organizationUrl(base, r.slug);
  const token = await withOrganization(r.organizationId, async () => {
    const owner = await activeMember(r.userId);
    await audit(owner!, { action: "setup.completed", target: { type: "organization", id: r.organizationId, name: r.orgName }, data: { via: "sign_up", slug: r.slug, region: region(), termsVersion: r.termsVersion } });
    const link = await issueServerSignInLink(db, r.organizationId, r.email);
    return link.ok ? link.token : null;
  });
  redirect(token ? `${orgUrl}/auth/email?token=${token}` : `${orgUrl}/sign-in`);
}
