import { randomBytes } from "node:crypto";
import { encryptSecret, isHosted } from "@gustwork/db";
import { githubAuthorizeUrl } from "@gustwork/forge-github";
import { NextResponse } from "next/server";
import { authorize, organization } from "@/lib/auth";
import { backToSetup } from "@/lib/github-flow";
import { GITHUB_RELAY_PATH, relayState, signUpBaseUrl } from "@/lib/hosted";
import { cookieSecure } from "@/lib/sign-in";
import { hostedGitHubOAuth, TRIAL_COOKIE, TRIAL_COOKIE_PATH, TRIAL_PENDING_SECONDS, type TrialPending } from "@/lib/trial";

/**
 * Hosted: "Verify GitHub account" (HALL-56). Sends the owner to the hosted GitHub App's user
 * authorization. GitHub sends the browser back to the bare domain (app/github/callback), which
 * forwards to ../callback here; the cookie set now is what that page checks.
 */
export async function POST(req: Request) {
  try {
    const owner = await authorize("manage_github");
    const org = await organization();
    const app = hostedGitHubOAuth();
    if (!isHosted() || !org.slug) throw new Error("Only hosted organizations have a trial.");
    if (!app) throw new Error("GitHub verification isn't configured on this server (GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET).");
    const state = relayState(org.slug, randomBytes(24).toString("base64url"));
    const pending: TrialPending = { state, organizationId: org.id, userId: owner.id, expiresAt: Date.now() + TRIAL_PENDING_SECONDS * 1000 };
    const res = NextResponse.redirect(githubAuthorizeUrl(app, { redirectUri: `${signUpBaseUrl()}${GITHUB_RELAY_PATH}`, state }), 303);
    res.cookies.set(TRIAL_COOKIE, encryptSecret(JSON.stringify(pending)), {
      httpOnly: true,
      sameSite: "lax",
      secure: await cookieSecure(org),
      path: TRIAL_COOKIE_PATH,
      maxAge: TRIAL_PENDING_SECONDS,
    });
    return res;
  } catch (err) {
    return backToSetup(req, { error: err, step: "trial" });
  }
}
