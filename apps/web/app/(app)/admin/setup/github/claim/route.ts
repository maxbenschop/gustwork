import { ForbiddenError } from "@gustwork/core";
import { encryptSecret, isHosted, noteClaimStateInstallation } from "@gustwork/db";
import { GitHubIdentityError, githubAuthorizeUrl } from "@gustwork/forge-github";
import { NextResponse, type NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { FOUND_TTL_MS, claimMessage, finishConnect, makeApprovalLink, parseInstallationId, type FoundInstallations } from "@/lib/github-claim";
import { APPROVAL_COOKIE, APPROVAL_COOKIE_PATH, FOUND_COOKIE, claimDeps, hostedGitHub, relayRedirectUri } from "@/lib/github-hosted";
import { relaySecret, relayState } from "@/lib/hosted";
import { baseUrl, cookieSecure } from "@/lib/sign-in";

/**
 * Hosted: finishes "Connect GitHub" (HALL-50). GitHub's redirect arrives through the bare domain's
 * relay with the state, the `installation_id` it says was installed, and (when the App asks for
 * user authorization during installation) a `code` proving who the person is on GitHub.
 *
 * - No code yet: the installation id is noted on the unused state and the person is sent to
 *   authorize, with the same state, so their identity is proved in this same round trip.
 * - With a code: the state is used up, and the claim rules in lib/github-claim.ts decide. Nothing
 *   GitHub's redirect says is trusted on its own.
 * - With a code and no installation ("Find installations", ../find): the unclaimed installations
 *   the person administers are sealed into a cookie for ../pick, and the setup page lists them.
 */
export async function GET(req: NextRequest) {
  const org = await organization();
  const base = await baseUrl(org);
  const back = (q: { error?: string; notice?: string }) => {
    const url = new URL("/admin/setup", base);
    if (q.error) url.searchParams.set("error", q.error.slice(0, 300));
    if (q.notice) url.searchParams.set("notice", q.notice);
    url.hash = "github";
    return NextResponse.redirect(url, 303);
  };
  try {
    const actor = await authorize("manage_github");
    if (!isHosted() || !org.slug) return back({ error: "Only hosted organizations connect the shared GitHub App." });
    const q = req.nextUrl.searchParams;
    const secret = relaySecret(q.get("state"), "c");
    if (q.get("error")) return back({ error: q.get("error") === "access_denied" ? "You cancelled on GitHub. Nothing was connected." : `GitHub said: ${q.get("error_description") ?? q.get("error")}` });
    if (q.get("setup_action") === "request") {
      return back({ notice: "github-requested" });
    }
    const code = q.get("code");
    const gh = await hostedGitHub();
    if (!code) {
      const installationId = parseInstallationId(q.get("installation_id"));
      if (!secret || !installationId || !(await noteClaimStateInstallation(db, secret, installationId))) {
        return back({ error: claimMessage({ result: "bad_state" }) });
      }
      return NextResponse.redirect(githubAuthorizeUrl(gh.oauth, { redirectUri: relayRedirectUri(), state: relayState(org.slug, secret, "c") }), 303);
    }
    const outcome = await finishConnect(await claimDeps(db), { secret, userId: actor.id, installationId: parseInstallationId(q.get("installation_id")), code });
    if (outcome.result === "found") {
      if (!outcome.installations.length) return back({ notice: "github-none-found" });
      const found: FoundInstallations = { organizationId: actor.organizationId, userId: actor.id, github: outcome.github, installations: outcome.installations, expiresAt: Date.now() + FOUND_TTL_MS };
      const res = back({ notice: "github-found" });
      res.cookies.set(FOUND_COOKIE, encryptSecret(JSON.stringify(found)), {
        httpOnly: true,
        sameSite: "lax",
        secure: await cookieSecure(org),
        path: APPROVAL_COOKIE_PATH,
        maxAge: FOUND_TTL_MS / 1000,
      });
      return res;
    }
    if (outcome.result === "bad_state" || outcome.result === "unknown") return back({ error: claimMessage(outcome) });
    const target = { type: "github_installation", id: String(outcome.installationId), name: outcome.account.login };
    if (outcome.result === "claimed") {
      await audit(actor, { action: "github.installation_claimed", target, data: { githubLogin: outcome.github.login } });
      return back({ notice: "github-claimed" });
    }
    if (outcome.result === "already") return back({ notice: "github-already" });
    await audit(actor, { action: "github.installation_refused", target, data: { reason: outcome.result, githubLogin: outcome.github.login } });
    if (outcome.result === "taken") return back({ error: claimMessage(outcome) });
    // Not an owner of the GitHub account: the installation stays unclaimed, and an owner can approve it.
    const link = await makeApprovalLink(db, outcome.installationId, actor.id, base);
    await audit(actor, { action: "github.approval_link_created", target });
    const res = back({ notice: "github-needs-owner" });
    res.cookies.set(APPROVAL_COOKIE, encryptSecret(JSON.stringify({ link, account: outcome.account.login })), {
      httpOnly: true,
      sameSite: "lax",
      secure: await cookieSecure(org),
      path: APPROVAL_COOKIE_PATH,
      maxAge: 3600,
    });
    return res;
  } catch (err) {
    if (err instanceof GitHubIdentityError || err instanceof ForbiddenError) return back({ error: err.message });
    console.error("[github] connecting an installation failed", err);
    return back({ error: "Gustwork couldn't connect GitHub. Try again." });
  }
}
