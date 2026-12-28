import { isHosted, organizations, peekClaimState } from "@gustwork/db";
import { githubAuthorizeUrl } from "@gustwork/forge-github";
import { eq } from "drizzle-orm";
import { currentOrganizationId, db } from "@/lib/db";
import { hostedGitHub, relayRedirectUri } from "@/lib/github-hosted";
import { relayState } from "@/lib/hosted";

/**
 * Hosted (HALL-50): "Approve with GitHub" on an owner's approval link. Sends them to the App's
 * user authorization; the link's own secret is the state, so GitHub's redirect comes back (through
 * the bare domain's relay) to ../callback for this organization and this link only.
 */
export async function POST(req: Request) {
  const token = String((await req.formData()).get("token") ?? "");
  const orgId = await currentOrganizationId();
  const fail = () => new Response("This approval link doesn't work. Ask for a new one.", { status: 400 });
  if (!isHosted() || !orgId || !(await peekClaimState(db, token, "approve"))) return fail();
  const [org] = await db.select({ slug: organizations.slug }).from(organizations).where(eq(organizations.id, orgId));
  if (!org?.slug) return fail();
  const gh = await hostedGitHub();
  return Response.redirect(githubAuthorizeUrl(gh.oauth, { redirectUri: relayRedirectUri(), state: relayState(org.slug, token, "a") }), 303);
}
