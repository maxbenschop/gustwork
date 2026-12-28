import { isSetUp, organizationFor, SESSION_COOKIE, validateSession } from "@gustwork/auth";
import { blockMessage, isHosted, organizationState, orgDb, resolverDb } from "@gustwork/db";
import { NextResponse, type NextRequest } from "next/server";
import { isSignUpHost, isSignUpPath } from "./lib/hosted";
import { contentSecurityPolicy } from "./lib/security-headers";

/**
 * Every request needs a signed-in person, except sign-in, setup, and the invitation and join
 * pages (their link is the credential; see app/(auth)/join/actions.ts). Before first-run
 * setup, everything goes to /setup. Webhooks carry no session either: their route checks the
 * sender's signature itself (app/api/webhooks/github/route.ts), and so do Slack's requests
 * (app/api/slack). The CLI's API authenticates its own bearer token (app/api/v1, lib/api.ts), and
 * `gustwork login` starts with no credential at all (app/api/cli). /api/health says only whether the app can
 * reach its database; /api/health/live and /api/health/ready are the probes (docs/monitoring/README.md), and
 * /api/metrics checks its own bearer token (GUSTWORK_METRICS_TOKEN). Pages and server actions check the session again
 * (lib/auth.ts), so this is the first line, not the only one.
 *
 * Which organization a request is for comes from organizationFor (@gustwork/auth): the install's
 * only one, or on hosted the one named by the host, which a session cookie must agree with.
 * On hosted, the bare domain (GUSTWORK_HOSTED_DOMAIN) has no organization: it serves sign-up
 * (app/(auth)/sign-up) and nothing else.
 *
 * Every request also gets an id: the caller's `x-request-id` when it sent a sane one (a load
 * balancer usually does), a new one otherwise. Server code reads it through `requestLog()`
 * (lib/telemetry.ts); the response echoes it so a person can quote it.
 *
 * And a fresh nonce for the Content-Security-Policy (lib/security-headers.ts), which browsers enforce.
 * Next.js finds it in the request's policy header; a route that writes its own <script> reads `x-nonce`.
 */

// /github/approve/: hosted, the link an installer sends to an owner of their GitHub account, who
// needs no Gustwork account; the link is the credential and GitHub proves who they are (HALL-50).
// /scim/v2: identity providers' provisioning calls, which authenticate with their own bearer token (lib/scim-route.ts).
const PUBLIC = ["/sign-in", "/setup", "/source", "/auth/", "/invite/", "/join/", "/api/webhooks/", "/api/slack/", "/api/v1/", "/api/cli/", "/github/approve/", "/scim/"];
const isPublic = (path: string) => PUBLIC.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`));

const g = globalThis as unknown as { __gustworkSetUp?: Set<string> };

/** Setup never un-happens, so once it's done this stops asking the database. (/setup itself re-checks.) */
async function setUp(orgId: string | null) {
  if (!orgId) return false;
  const done = (g.__gustworkSetUp ??= new Set());
  if (done.has(orgId)) return true;
  if (await isSetUp(orgDb(orgId), orgId)) done.add(orgId);
  return done.has(orgId);
}

/** Probes and the metrics scrape carry no session and must answer before setup too. */
const UNAUTHENTICATED = new Set(["/api/health", "/api/health/live", "/api/health/ready", "/api/metrics"]);

/**
 * Hosted: why the organization is closed (suspended by an operator, or being deleted; HALL-54), or
 * null, and whether it is only suspended. Remembered for a few seconds per organization so not
 * every request asks the database.
 */
const BLOCK_TTL_MS = 10_000;
type Closure = { message: string; suspendedOnly: boolean } | null;
const blocks = new Map<string, { at: number; closure: Closure }>();
async function closed(orgId: string): Promise<Closure> {
  const hit = blocks.get(orgId);
  if (hit && Date.now() - hit.at < BLOCK_TTL_MS) return hit.closure;
  const state = await organizationState(orgDb(orgId));
  const message = blockMessage(state);
  const closure = message ? { message, suspendedOnly: !state?.deletionRequestedAt } : null;
  if (blocks.size > 1000) blocks.clear();
  blocks.set(orgId, { at: Date.now(), closure });
  return closure;
}

/**
 * What stays open in a suspended (not deleting) organization, so its owner can still leave: sign
 * in, then export or delete it at Admin → Organization. The page, its export route and its actions
 * check `manage_organization` themselves; everyone else still needs a session below.
 */
const LEAVE = ["/sign-in", "/auth/", "/admin/organization"];
const isLeavePath = (path: string) => LEAVE.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`));
const LEAVE_HINT = " Its owner can still export or delete it at /admin/organization.";

export async function proxy(req: NextRequest) {
  const given = req.headers.get("x-request-id");
  const requestId = given && /^[\w.:-]{1,128}$/.test(given) ? given : crypto.randomUUID();
  const res = await route(req, requestId);
  res.headers.set("x-request-id", requestId);
  return res;
}

async function route(req: NextRequest, requestId: string) {
  const { pathname, search } = req.nextUrl;
  const forward = () => {
    const headers = new Headers(req.headers);
    headers.set("x-gustwork-path", `${pathname}${search}`);
    headers.set("x-request-id", requestId);
    const nonce = btoa(crypto.randomUUID());
    const policy = contentSecurityPolicy(nonce);
    // Next.js reads the nonce from here, so the caller's own must not get through.
    headers.delete("content-security-policy-report-only");
    headers.set("content-security-policy", policy);
    headers.set("x-nonce", nonce);
    const res = NextResponse.next({ request: { headers } });
    res.headers.set("content-security-policy", policy);
    return res;
  };
  const to = (path: string) => NextResponse.redirect(new URL(path, req.url));

  // Health checks (container, installer, `gustwork doctor`, Kubernetes probes) and Prometheus carry no session.
  if (UNAUTHENTICATED.has(pathname)) return forward();
  const session = req.cookies.get(SESSION_COOKIE)?.value;
  const orgId = await organizationFor(resolverDb(), { host: req.headers.get("host"), sessionToken: session });
  if (!(await setUp(orgId))) {
    // Hosted: the bare domain signs people up; any other address without an organization (or
    // with a session from another one) is not found. There is no setup to go to.
    if (isHosted()) {
      if (!orgId && isSignUpHost(req.headers.get("host"))) {
        if (isSignUpPath(pathname)) return forward();
        if (pathname === "/") return to("/sign-up");
      }
      return new NextResponse("There is no Gustwork organization at this address.", { status: 404 });
    }
    return pathname === "/setup" ? forward() : to("/setup");
  }
  if (isHosted() && orgId) {
    const closure = await closed(orgId);
    if (closure && !(closure.suspendedOnly && isLeavePath(pathname))) {
      const message = closure.suspendedOnly ? `${closure.message}${LEAVE_HINT}` : closure.message;
      return new NextResponse(message, { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  }
  if (isPublic(pathname)) return forward();

  if (orgId && (await validateSession(orgDb(orgId), session))) return forward();
  if (req.method !== "GET" && req.method !== "HEAD") return new NextResponse("Your session has ended. Sign in again.", { status: 401 });
  const res = to(pathname === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(`${pathname}${search}`)}`);
  res.cookies.delete(SESSION_COOKIE);
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|icon.svg|favicon.ico).*)"],
};
