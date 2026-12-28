import { isHosted } from "@gustwork/db";
import { type NextRequest } from "next/server";
import { githubRelayTarget, isSignUpHost } from "@/lib/hosted";

/**
 * Hosted only, on the bare domain: GitHub sends the browser here after the hosted GitHub App's user
 * authorization (its one registered callback URL). This forwards GitHub's query string to the
 * organization the `state` names, whose own page checks the state against the cookie it set,
 * the signed-in owner, and the code (app/(app)/admin/setup/trial/callback). Nothing is trusted here.
 */
export async function GET(req: NextRequest) {
  if (!isHosted() || !isSignUpHost(req.headers.get("host"))) return new Response("Not found.", { status: 404 });
  const target = githubRelayTarget(req.nextUrl.searchParams);
  if (!target) return new Response("GitHub sent you back without saying which organization this was for. Start again from your organization's setup page.", { status: 400 });
  return Response.redirect(target, 303);
}
