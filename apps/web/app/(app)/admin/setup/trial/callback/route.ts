import { ForbiddenError } from "@gustwork/core";
import { decryptSecret, startTrial } from "@gustwork/db";
import { GitHubIdentityError, githubUserFromCode } from "@gustwork/forge-github";
import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { GITHUB_RELAY_PATH, signUpBaseUrl } from "@/lib/hosted";
import { baseUrl } from "@/lib/sign-in";
import { hostedGitHubOAuth, pendingProblem, TRIAL_COOKIE, TRIAL_COOKIE_PATH, TRIAL_USED, type TrialPending } from "@/lib/trial";

/**
 * Hosted: finishes "Verify GitHub account" (HALL-56). GitHub's redirect arrives here through the
 * bare domain (app/github/callback). The pending cookie must match the state, this organization
 * and the owner signed in now; it is deleted whatever happens, so a redirect works once. Then the
 * code is exchanged for the owner's GitHub account (the same proof HALL-50 uses to claim an
 * installation), and that account starts the trial unless it already started one.
 */
export async function GET(req: NextRequest) {
  const org = await organization();
  const base = await baseUrl(org);
  const back = (q: { error?: string; notice?: string }) => {
    const url = new URL("/admin/setup", base);
    if (q.error) url.searchParams.set("error", q.error.slice(0, 300));
    if (q.notice) url.searchParams.set("notice", q.notice);
    url.hash = "trial";
    const res = NextResponse.redirect(url, 303);
    res.cookies.delete({ name: TRIAL_COOKIE, path: TRIAL_COOKIE_PATH });
    return res;
  };
  let pending: TrialPending | null = null;
  try {
    pending = JSON.parse(decryptSecret(req.cookies.get(TRIAL_COOKIE)?.value ?? "")) as TrialPending;
  } catch {
    pending = null;
  }
  try {
    const owner = await authorize("manage_github");
    const q = req.nextUrl.searchParams;
    const problem = pendingProblem(pending, { state: q.get("state"), organizationId: org.id, userId: owner.id });
    if (problem) return back({ error: problem });
    if (q.get("error")) return back({ error: q.get("error") === "access_denied" ? "You cancelled on GitHub. The trial starts once you verify a GitHub account." : `GitHub said: ${q.get("error_description") ?? q.get("error")}` });
    const app = hostedGitHubOAuth();
    if (!app) return back({ error: "GitHub verification isn't configured on this server." });
    const github = await githubUserFromCode(app, { code: q.get("code") ?? "", redirectUri: `${signUpBaseUrl()}${GITHUB_RELAY_PATH}` });
    const result = await startTrial(db, github, owner.id);
    const target = { type: "github_account", id: String(github.id), name: `@${github.login}` };
    if (result === "used") {
      await audit(owner, { action: "trial.refused", target, data: { reason: "used" } });
      return back({ error: TRIAL_USED });
    }
    if (result === "started") await audit(owner, { action: "trial.started", target });
    return back({ notice: result === "started" ? "trial-started" : "trial-already" });
  } catch (err) {
    if (err instanceof GitHubIdentityError || err instanceof ForbiddenError) return back({ error: err.message });
    console.error("[trial] verifying a GitHub account failed", err);
    return back({ error: "Gustwork couldn't verify your GitHub account. Try again." });
  }
}
