import { githubAuthorizeUrl } from "@gustwork/forge-github";
import { createClaimState, isHosted } from "@gustwork/db";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { backToSetup } from "@/lib/github-flow";
import { hostedGitHub, relayRedirectUri } from "@/lib/github-hosted";
import { relayState } from "@/lib/hosted";

/**
 * Hosted "Find installations" (HALL-61): the App may already be installed on an account (from
 * GitHub, outside "Connect GitHub"), unclaimed. This sends the admin to prove their GitHub
 * identity only, with a single-use `connect` state that names no installation; ../claim then lists
 * the unclaimed installations on accounts they administer.
 */
export async function POST(req: Request) {
  try {
    const actor = await authorize("manage_github");
    const org = await organization();
    if (!isHosted() || !org.slug) throw new Error("Only hosted organizations connect the shared GitHub App.");
    const gh = await hostedGitHub();
    const secret = await createClaimState(db, { kind: "connect", userId: actor.id });
    return Response.redirect(githubAuthorizeUrl(gh.oauth, { redirectUri: relayRedirectUri(), state: relayState(org.slug, secret, "c") }), 303);
  } catch (err) {
    return backToSetup(req, { error: err });
  }
}
