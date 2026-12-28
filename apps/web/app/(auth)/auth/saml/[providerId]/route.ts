import { beginSaml, safeReturnTo, SamlError, samlSp } from "@gustwork/auth";
import { check } from "@gustwork/core";
import { encryptSecret } from "@gustwork/db";
import { NextResponse, type NextRequest } from "next/server";
import { currentUser, requestOrganization } from "@/lib/auth";
import { loadProvider, samlSettings } from "@/lib/identity-providers";
import { baseUrl, cookieSecure, SAML_COOKIE, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";

/** Sends the browser to the SAML identity provider (SP-initiated). `?test=1` is the owner's "Test sign-in" from Admin > Security. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ providerId: string }> }) {
  const { providerId } = await params;
  const test = req.nextUrl.searchParams.get("test") === "1";
  const org = await requestOrganization();
  const base = await baseUrl(org);
  const fail = (message: string) => {
    const res = NextResponse.redirect(new URL(test ? "/admin/security" : "/sign-in", base));
    res.cookies.set(SIGN_IN_ERROR_COOKIE, message, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };

  // This GET is same-site, so the session is here; remember who runs the test for the ACS.
  const tester = test ? await currentUser() : null;
  if (tester && !check(tester, "manage_sign_in").allowed) return fail("Only the owner can test single sign-on.");
  const provider = await loadProvider(providerId);
  if (!provider || provider.kind !== "saml" || provider.organizationId !== org?.id || (!provider.enabled && !test)) return fail("That sign-in option is no longer available.");

  try {
    const { url, pending } = await beginSaml(samlSettings(provider), samlSp(base, provider.id), { returnTo: safeReturnTo(req.nextUrl.searchParams.get("next")), test, testerId: tester?.id });
    const res = NextResponse.redirect(url);
    // The IdP comes back with a cross-site POST, which only carries a SameSite=None cookie, and
    // browsers only keep those when Secure. Over plain http (development) it is Lax: that works with
    // an IdP on the same site (localhost), and elsewhere the response reads as IdP-initiated.
    const secure = await cookieSecure(org);
    res.cookies.set(SAML_COOKIE, encryptSecret(JSON.stringify(pending)), { httpOnly: true, sameSite: secure ? "none" : "lax", secure, path: "/auth/saml", maxAge: 600 });
    return res;
  } catch (e) {
    return fail(e instanceof SamlError ? e.message : `Couldn't start signing in with ${provider.name}.`);
  }
}
