import { finishSaml, recordAssertion, safeReturnTo, SamlError, samlSp, samlTestProblem, type SamlPending } from "@gustwork/auth";
import { check } from "@gustwork/core";
import { decryptSecret, identityProviders } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { actorFor, requestOrganization } from "@/lib/auth";
import { db } from "@/lib/db";
import { loadProvider, samlSettings } from "@/lib/identity-providers";
import { baseUrl, SAML_COOKIE, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";
import { completeSsoSignIn } from "@/lib/sso";

/**
 * The assertion consumer service: the IdP posts its signed response here, for a sign-in Gustwork
 * started (SP-initiated) or one started from the IdP's dashboard (IdP-initiated, when allowed).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ providerId: string }> }) {
  const { providerId } = await params;
  const org = await requestOrganization();
  const base = await baseUrl(org);
  let pending: SamlPending | null = null;
  try {
    pending = JSON.parse(decryptSecret(req.cookies.get(SAML_COOKIE)?.value ?? "")) as SamlPending;
  } catch {
    pending = null;
  }
  // 303: the browser follows with a GET, not another POST.
  const done = (path: string, error?: string) => {
    const res = NextResponse.redirect(new URL(path, base), 303);
    res.cookies.delete({ name: SAML_COOKIE, path: "/auth/saml" });
    if (error) res.cookies.set(SIGN_IN_ERROR_COOKIE, error, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };
  const test = Boolean(pending?.test && pending.providerId === providerId);
  const back = test ? "/admin/security" : "/sign-in";

  const provider = await loadProvider(providerId);
  if (!provider || provider.kind !== "saml" || provider.organizationId !== org?.id) return done(back, "That sign-in option is no longer available.");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return done(back, `${provider.name} sent no SAML response.`);
  }
  const SAMLResponse = form.get("SAMLResponse");
  let result;
  try {
    result = await finishSaml(samlSettings(provider), samlSp(base, provider.id), { SAMLResponse: typeof SAMLResponse === "string" ? SAMLResponse : null }, pending);
  } catch (e) {
    return done(back, e instanceof SamlError ? e.message : `${provider.name} didn't sign you in.`);
  }
  // Each assertion signs in once, wherever it came from.
  if (!(await recordAssertion(db, provider.id, result.assertionId, result.expiresAt))) return done(back, `That sign-in from ${provider.name} was already used. Start again from the sign-in page.`);

  if (test && !result.idpInitiated) {
    // A test proves the connection works; it signs nobody in and can only be run by the owner.
    // The IdP's cross-site POST carries no session cookie, so the owner is the one who started the
    // test (named in the encrypted state cookie), checked again here in case their role changed.
    const owner = pending?.testerId ? await actorFor(pending.testerId) : null;
    if (!owner || !check(owner, "manage_sign_in").allowed) return done(back, "Only the owner can test single sign-on.");
    const problem = samlTestProblem(provider.name, result);
    if (problem) return done(back, problem);
    await db.update(identityProviders).set({ testedAt: new Date() }).where(eq(identityProviders.id, provider.id));
    await audit(owner, { action: "sso.provider_tested", target: { type: "identity_provider", id: provider.id, name: provider.name }, data: { issuer: provider.issuer, kind: "saml" } }, undefined, "sso");
    return done(`/admin/security?tested=${provider.id}`);
  }

  if (!provider.enabled) return done("/sign-in", `Sign-in with ${provider.name} is turned off.`);
  const signedIn = await completeSsoSignIn(provider, org!, result.claims);
  if (!signedIn.ok) return done("/sign-in", signedIn.error);
  // IdP-initiated: RelayState may name a page here; anything else goes home.
  const relay = form.get("RelayState");
  return done(result.idpInitiated ? safeReturnTo(typeof relay === "string" ? relay : "/") : safeReturnTo(pending?.returnTo));
}
