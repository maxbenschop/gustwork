import { finishOidc, OidcError, safeReturnTo, testSignInProblem, type OidcPending } from "@gustwork/auth";
import { check } from "@gustwork/core";
import { decryptSecret, identityProviders } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { currentUser, requestOrganization } from "@/lib/auth";
import { db } from "@/lib/db";
import { loadProvider, oidcSettings } from "@/lib/identity-providers";
import { completeSsoSignIn } from "@/lib/sso";
import { baseUrl, OIDC_COOKIE, oidcRedirectUri, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";

/** Where the identity provider sends the browser back. Verifies the response and signs the person in. */
export async function GET(req: NextRequest) {
  const org = await requestOrganization();
  const base = await baseUrl(org);
  let pending: OidcPending | null = null;
  try {
    pending = JSON.parse(decryptSecret(req.cookies.get(OIDC_COOKIE)?.value ?? "")) as OidcPending;
  } catch {
    pending = null;
  }
  const done = (path: string, error?: string) => {
    const res = NextResponse.redirect(new URL(path, base));
    res.cookies.delete({ name: OIDC_COOKIE, path: "/auth/oidc" });
    if (error) res.cookies.set(SIGN_IN_ERROR_COOKIE, error, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };
  if (!pending) return done("/sign-in", "Signing in took too long or was started in another browser. Try again.");
  const back = pending.test ? "/admin/security" : "/sign-in";

  const provider = await loadProvider(pending.providerId);
  if (!provider || provider.kind !== "oidc" || provider.organizationId !== org?.id) return done(back, "That sign-in option is no longer available.");

  // Use the public URL, not the one this server sees behind a proxy: the redirect URI must match exactly.
  const callbackUrl = new URL(`${oidcRedirectUri(base)}${req.nextUrl.search}`);
  let claims;
  try {
    claims = await finishOidc(await oidcSettings(provider), callbackUrl, pending);
  } catch (e) {
    return done(back, e instanceof OidcError ? e.message : `${provider.name} didn't sign you in.`);
  }

  if (pending.test) {
    // A test proves the connection works; it signs nobody in and can only be run by the owner.
    const owner = await currentUser();
    if (!check(owner, "manage_sign_in").allowed) return done("/", "Only the owner can test single sign-on.");
    // Passing means members will be able to sign in: the token must carry an email the provider vouches for.
    const problem = testSignInProblem(provider, claims);
    if (problem) return done(back, problem);
    await db.update(identityProviders).set({ testedAt: new Date() }).where(eq(identityProviders.id, provider.id));
    await audit(owner, { action: "sso.provider_tested", target: { type: "identity_provider", id: provider.id, name: provider.name }, data: { issuer: provider.issuer } }, undefined, "sso");
    return done(`/admin/security?tested=${provider.id}`);
  }

  if (!provider.enabled) return done("/sign-in", `Sign-in with ${provider.name} is turned off.`);
  const result = await completeSsoSignIn(provider, org!, claims);
  if (!result.ok) return done("/sign-in", result.error);
  // Already checked when sign-in started; checked again so the redirect never depends on one place.
  return done(safeReturnTo(pending.returnTo));
}
