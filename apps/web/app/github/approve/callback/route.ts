import { isHosted } from "@gustwork/db";
import { GitHubIdentityError, GitHubKeptOutError } from "@gustwork/forge-github";
import { type NextRequest } from "next/server";
import { requestOrganization } from "@/lib/auth";
import { currentOrganizationId, db } from "@/lib/db";
import { finishApproval } from "@/lib/github-claim";
import { auditAsGitHubUser, claimDeps } from "@/lib/github-hosted";
import { relaySecret } from "@/lib/hosted";
import { baseUrl } from "@/lib/sign-in";

/**
 * Hosted (HALL-50): GitHub's redirect after an owner's approval, through the bare domain's relay.
 * The link is used up here whatever happens. The claim goes through only if the GitHub user who
 * signed in administers the account the installation is on (lib/github-claim.ts).
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const secret = relaySecret(q.get("state"), "a");
  const base = await baseUrl(await requestOrganization());
  const done = (result: string) => Response.redirect(new URL(`/github/approve/${encodeURIComponent(secret ?? "x")}?result=${result}`, base), 303);
  const orgId = await currentOrganizationId();
  if (!isHosted() || !orgId || !secret) return done("bad_state");
  if (q.get("error")) return done("error");
  try {
    const outcome = await finishApproval(await claimDeps(db), { secret, code: q.get("code") ?? "" });
    if ("account" in outcome) {
      const target = { type: "github_installation", id: String(outcome.installationId), name: outcome.account.login };
      await auditAsGitHubUser(
        db,
        orgId,
        outcome.github.login,
        outcome.result === "claimed" || outcome.result === "already"
          ? { action: "github.installation_claimed", target, data: { approvedBy: outcome.github.login } }
          : { action: "github.installation_refused", target, data: { reason: outcome.result, githubLogin: outcome.github.login } },
      );
    }
    return done(outcome.result);
  } catch (err) {
    if (!(err instanceof GitHubIdentityError)) console.error("[github] approving an installation failed", err);
    return done(err instanceof GitHubKeptOutError ? "kept_out" : "error");
  }
}
