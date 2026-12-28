import { beginOidc, OidcError, safeReturnTo } from "@gustwork/auth";
import { check } from "@gustwork/core";
import { encryptSecret } from "@gustwork/db";
import { NextResponse, type NextRequest } from "next/server";
import { currentUser, requestOrganization } from "@/lib/auth";
import { db } from "@/lib/db";
import { loadProvider, oidcSettings } from "@/lib/identity-providers";
import { baseUrl, cookieSecure, OIDC_COOKIE, oidcRedirectUri, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";

/** Sends the browser to the identity provider. `?test=1` is the owner's "Test sign-in" from Settings. */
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

  if (test && !check(await currentUser(), "manage_sign_in").allowed) return fail("Only the owner can test single sign-on.");
  const provider = await loadProvider(providerId);
  if (!provider || provider.kind !== "oidc" || provider.organizationId !== org?.id || (!provider.enabled && !test)) return fail("That sign-in option is no longer available.");

  try {
    const { url, pending } = await beginOidc(await oidcSettings(provider), oidcRedirectUri(base), { providerId, returnTo: safeReturnTo(req.nextUrl.searchParams.get("next")), test });
    const res = NextResponse.redirect(url);
    // SameSite=Lax: the identity provider's redirect back is a top-level GET, which carries it.
    res.cookies.set(OIDC_COOKIE, encryptSecret(JSON.stringify(pending)), { httpOnly: true, sameSite: "lax", secure: await cookieSecure(org), path: "/auth/oidc", maxAge: 600 });
    return res;
  } catch (e) {
    return fail(e instanceof OidcError ? e.message : `Couldn't start signing in with ${provider.name}.`);
  }
}
