import { randomToken, safeReturnTo } from "@gustwork/auth";
import { encryptSecret } from "@gustwork/db";
import { githubAuthorizeUrl } from "@gustwork/forge-github";
import { NextResponse, type NextRequest } from "next/server";
import { requestOrganization } from "@/lib/auth";
import { baseUrl, cookieSecure, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";
import { githubCallbackUrl, githubSignInApp, GITHUB_STATE_COOKIE, GITHUB_STATE_PATH, signInChoices, type GitHubRoundTrip } from "@/lib/sign-in-options";

/**
 * "Sign in with GitHub": sends the browser to the GitHub App's user authorization. The state goes
 * in an encrypted cookie, so only this browser can finish the round trip (../github/callback).
 */
export async function GET(req: NextRequest) {
  const org = await requestOrganization();
  const base = await baseUrl(org);
  if (!org?.setupCompletedAt) return NextResponse.redirect(new URL("/setup", base));
  const fail = (message: string) => {
    const res = NextResponse.redirect(new URL("/sign-in", base));
    res.cookies.set(SIGN_IN_ERROR_COOKIE, message, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };
  const app = await githubSignInApp(org).catch(() => null);
  if (!app || !(await signInChoices(org)).github) return fail("Signing in with GitHub isn't available on this Gustwork. Sign in another way.");
  const trip: GitHubRoundTrip = { state: randomToken(), mode: "sign_in", next: safeReturnTo(req.nextUrl.searchParams.get("next")) };
  const res = NextResponse.redirect(githubAuthorizeUrl(app, { redirectUri: await githubCallbackUrl(org), state: trip.state }));
  // SameSite=Lax: GitHub's redirect back is a top-level GET, which carries it.
  res.cookies.set(GITHUB_STATE_COOKIE, encryptSecret(JSON.stringify(trip)), { httpOnly: true, sameSite: "lax", secure: await cookieSecure(org), path: GITHUB_STATE_PATH, maxAge: 600 });
  return res;
}
