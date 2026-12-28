import { createClaimState, isHosted } from "@gustwork/db";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { backToSetup } from "@/lib/github-flow";
import { hostedGitHub } from "@/lib/github-hosted";
import { relayState } from "@/lib/hosted";

/**
 * Hosted "Connect GitHub" (HALL-50): sends an admin to install the one public GitHub App, or to
 * change the repositories of an installation that exists. The `state` is single-use, bound to this
 * organization and this admin; GitHub returns it with the installation and the admin's user
 * authorization to ../claim, through the bare domain's relay.
 */
export async function POST(req: Request) {
  try {
    const actor = await authorize("manage_github");
    const org = await organization();
    if (!isHosted() || !org.slug) throw new Error("Only hosted organizations connect the shared GitHub App.");
    const gh = await hostedGitHub();
    const secret = await createClaimState(db, { kind: "connect", userId: actor.id });
    return Response.redirect(await gh.installUrl(relayState(org.slug, secret, "c")), 303);
  } catch (err) {
    return backToSetup(req, { error: err });
  }
}
