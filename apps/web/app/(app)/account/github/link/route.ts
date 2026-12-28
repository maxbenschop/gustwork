import { randomToken } from "@gustwork/auth";
import { encryptSecret } from "@gustwork/db";
import { githubAuthorizeUrl } from "@gustwork/forge-github";
import { NextResponse } from "next/server";
import { activeMember, currentSession, organization } from "@/lib/auth";
import { baseUrl, cookieSecure } from "@/lib/sign-in";
import { githubCallbackUrl, githubSignInApp, GITHUB_STATE_COOKIE, GITHUB_STATE_PATH, type GitHubRoundTrip } from "@/lib/sign-in-options";

/**
 * "Link GitHub" on Your account: proves which GitHub account is the signed-in person's, through the
 * GitHub App's user authorization. A POST from the page, so another site can't start it. The round
 * trip is bound to this person and this session; /auth/github/callback finishes it.
 */
export async function POST() {
  const [session, org] = await Promise.all([currentSession(), organization()]);
  const base = await baseUrl(org);
  const me = await activeMember(session.userId);
  const back = (error: string) => NextResponse.redirect(new URL(`/account?github=${error}`, base), 303);
  // Offered while single sign-on is required too: the link also proves whose comments on GitHub start work (gustwork#225).
  if (!me) return back("unavailable");
  const app = await githubSignInApp(org).catch(() => null);
  if (!app) return back("unavailable");
  const trip: GitHubRoundTrip = { state: randomToken(), mode: "link", userId: session.userId, sessionId: session.sessionId };
  const res = NextResponse.redirect(githubAuthorizeUrl(app, { redirectUri: await githubCallbackUrl(org), state: trip.state }), 303);
  res.cookies.set(GITHUB_STATE_COOKIE, encryptSecret(JSON.stringify(trip)), { httpOnly: true, sameSite: "lax", secure: await cookieSecure(org), path: GITHUB_STATE_PATH, maxAge: 600 });
  return res;
}
