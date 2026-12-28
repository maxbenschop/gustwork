import { linkGitHubAccount, memberByGitHubId, safeReturnTo, SESSION_COOKIE, validateSession } from "@gustwork/auth";
import { decryptSecret } from "@gustwork/db";
import { GitHubIdentityError, githubUserFromCode, type GitHubUser } from "@gustwork/forge-github";
import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { audit, auditAs } from "@/lib/audit";
import { activeMember, requestOrganization, signInBrowser, SsoRequiredError } from "@/lib/auth";
import { db } from "@/lib/db";
import { baseUrl, SIGN_IN_ERROR_COOKIE } from "@/lib/sign-in";
import { githubCallbackUrl, githubSignInApp, GITHUB_STATE_COOKIE, GITHUB_STATE_PATH, signInChoices, type GitHubRoundTrip } from "@/lib/sign-in-options";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Where GitHub sends the browser back, for "Sign in with GitHub" and for "Link GitHub" on Your
 * account. The state must match the encrypted cookie this browser got when it left, so a code
 * from someone else's round trip can't sign anyone in or link someone else's GitHub account.
 *
 * Signing in never creates an account: the GitHub account must be linked to an active member.
 */
export async function GET(req: NextRequest) {
  const org = await requestOrganization();
  const base = await baseUrl(org);
  let trip: GitHubRoundTrip | null = null;
  try {
    trip = JSON.parse(decryptSecret(req.cookies.get(GITHUB_STATE_COOKIE)?.value ?? "")) as GitHubRoundTrip;
  } catch {
    trip = null;
  }
  const done = (path: string, error?: string) => {
    const res = NextResponse.redirect(new URL(path, base));
    res.cookies.delete({ name: GITHUB_STATE_COOKIE, path: GITHUB_STATE_PATH });
    if (error) res.cookies.set(SIGN_IN_ERROR_COOKIE, error, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 });
    return res;
  };
  const state = req.nextUrl.searchParams.get("state") ?? "";
  if (!org?.setupCompletedAt || !trip || !state || !same(state, trip.state)) {
    return done("/sign-in", "Signing in with GitHub took too long or was started in another browser. Try again.");
  }
  const back = trip.mode === "link" ? "/account" : "/sign-in";
  const linkError = (code: string) => done(`/account?github=${code}`);
  // Denied on GitHub ("Cancel"): nothing to say beyond going back.
  if (req.nextUrl.searchParams.get("error")) return trip.mode === "link" ? linkError("cancelled") : done("/sign-in");

  const app = await githubSignInApp(org).catch(() => null);
  if (!app) return trip.mode === "link" ? linkError("unavailable") : done(back, "Signing in with GitHub isn't available on this Gustwork. Sign in another way.");
  let github: GitHubUser;
  try {
    github = await githubUserFromCode(app, { code: req.nextUrl.searchParams.get("code") ?? "", redirectUri: await githubCallbackUrl(org) });
  } catch (e) {
    const message = e instanceof GitHubIdentityError ? e.message : "GitHub didn't confirm your account. Try again.";
    return trip.mode === "link" ? linkError("failed") : done(back, message);
  }

  if (trip.mode === "link") {
    // The person who started linking, still signed in on this browser: not whoever holds the cookie now.
    const session = await validateSession(db, req.cookies.get(SESSION_COOKIE)?.value);
    const me = session && session.userId === trip.userId && session.sessionId === trip.sessionId ? await activeMember(session.userId) : null;
    if (!me || me.organizationId !== org.id) return done("/sign-in", "Sign in again, then link GitHub from Your account.");
    const r = await linkGitHubAccount(db, me, github);
    if (!r.ok) return linkError("taken");
    await audit(me, { action: "github.account_linked", target: { type: "github_account", id: String(github.id), name: `@${github.login}` }, data: { githubUserId: github.id, ...(r.previous && r.previous !== github.id ? { replaced: r.previous } : {}) } });
    return done("/account?github=linked");
  }

  // Hidden while SSO is required; checked again here, since the start page could be stale.
  if (!(await signInChoices(org)).github) return done("/sign-in", "Signing in with GitHub isn't available on this Gustwork. Sign in another way.");
  const member = await memberByGitHubId(db, org.id, github.id);
  if (!member) {
    await auditAs(org.id, { id: null, name: `@${github.login} on GitHub`, kind: "person" }, {
      action: "sign_in.failed",
      target: { type: "github_account", id: String(github.id), name: `@${github.login}` },
      data: { method: "github", reason: "not_linked" },
    }).catch(() => {});
    return done(
      "/sign-in",
      `No one in ${org.name} has linked the GitHub account @${github.login}. Sign in another way, then link GitHub from Your account. If you aren't a member yet, ask an admin for an invitation.`,
    );
  }
  try {
    await signInBrowser(member, org, "github");
  } catch (e) {
    if (e instanceof SsoRequiredError) return done("/sign-in", e.message);
    throw e;
  }
  return done(safeReturnTo(trip.next));
}
