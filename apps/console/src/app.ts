/**
 * The operator console (HALL-54, docs/hosted.md section 6, docs/operator-console.md): hosted
 * Gustwork's own staff page, a separate process from the web app and behind our own SSO.
 *
 * What an operator sees without asking anyone: the list of organizations (name, address, region,
 * state), their support grants, how many runs each has queued and running, and the install's
 * workers and health report, and each organization's plan and limit overrides, which they can
 * change (HALL-60; written with the system handle, logged in the organization's audit log), and
 * the hosted GitHub App's installations, which they can move between organizations (HALL-61,
 * audited on both organizations). Everything inside an organization (people, workspaces, runs) is read
 * only through `withSupportAccess` (@gustwork/db), which needs an open, unexpired grant for that
 * operator and writes each look to the organization's own audit log.
 *
 * A fetch-style handler (Request → Response) so tests can call it directly; src/index.ts serves it.
 */
import { createHash } from "node:crypto";
import { hashToken, randomToken, sameHash, type OidcClaims, type OidcPending, type OidcSettings } from "@gustwork/auth";
import {
  activeGrant,
  cancelDeletion,
  decryptSecret,
  encryptSecret,
  endSupportGrant,
  githubInstallations,
  grantsOf,
  isUuid,
  LIMIT_KEYS,
  moveInstallation,
  openSupportGrant,
  operatorActor,
  operatorSessions,
  organizations,
  planOverview,
  resumeOrganization,
  runs,
  sandboxWorkers,
  setOrganizationPlan,
  SUPPORT_GRANT_DEFAULT_HOURS,
  SUPPORT_GRANT_MAX_HOURS,
  SupportAccessError,
  suspendOrganization,
  systemReports,
  users,
  withSupportAccess,
  workspaces,
  type BasePool,
  type Db,
  type PlanOverview,
} from "@gustwork/db";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { isOperator, type ConsoleConfig } from "./config";
import { html, page, type Raw } from "./html";

export const SESSION_COOKIE = "gustwork_operator";
const PENDING_COOKIE = "gustwork_operator_oidc";
/** An operator signs in again after this long, whatever they do. */
export const SESSION_HOURS = 8;
/** Workers report every 30 seconds; one quiet this long has stopped. */
const WORKER_QUIET_MS = 2 * 60_000;

export interface ConsoleDeps {
  config: ConsoleConfig;
  /** The unscoped system handle: lists organizations, writes grants and audit events. */
  system: Db;
  /** The gustwork_app pool (DATABASE_URL) that reads under a support grant use. Default: the process's pool. */
  base?: BasePool;
  /** Our SSO. Default: openid-client through @gustwork/auth. */
  oidc: {
    begin(s: OidcSettings, redirectUri: string, pending: Pick<OidcPending, "providerId" | "returnTo" | "test">): Promise<{ url: string; pending: OidcPending }>;
    finish(s: OidcSettings & { name: string }, callbackUrl: URL, pending: OidcPending): Promise<OidcClaims>;
  };
  now?: () => Date;
}

interface Operator {
  email: string;
  token: string;
  csrf: string;
}

const csrfFor = (token: string) => createHash("sha256").update(`${token}:csrf`).digest("hex");

function cookies(req: Request): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim()));
  }
  return out;
}

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
};

const respond = (body: string, status = 200, extra: Record<string, string> = {}) => new Response(body, { status, headers: { ...HEADERS, ...extra } });
const redirect = (to: string, setCookies: string[] = []) => {
  const headers = new Headers({ location: to, "cache-control": "no-store" });
  for (const c of setCookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
};

export function createConsole(deps: ConsoleDeps): (req: Request) => Promise<Response> {
  const { config, system } = deps;
  const now = () => deps.now?.() ?? new Date();
  const secure = config.url.startsWith("https:");
  const cookie = (name: string, value: string, opts: { maxAge: number; path?: string; sameSite?: "Lax" | "Strict" }) =>
    `${name}=${encodeURIComponent(value)}; Path=${opts.path ?? "/"}; HttpOnly; SameSite=${opts.sameSite ?? "Strict"}; Max-Age=${opts.maxAge}${secure ? "; Secure" : ""}`;
  const sso = { ...config.oidc, name: "Gustwork SSO" };
  const redirectUri = `${config.url}/auth/callback`;

  async function signedIn(req: Request): Promise<Operator | null> {
    const token = cookies(req).get(SESSION_COOKIE);
    if (!token) return null;
    const [s] = await system
      .select()
      .from(operatorSessions)
      .where(and(eq(operatorSessions.tokenHash, hashToken(token)), gt(operatorSessions.expiresAt, now())));
    // Someone removed from GUSTWORK_OPERATORS is out at once, even with a session.
    if (!s || !isOperator(s.email, config.operators)) return null;
    return { email: s.email, token, csrf: csrfFor(token) };
  }

  const view = (op: Operator, title: string, body: Raw, status = 200) => respond(page(title, body, { operator: op.email, csrf: op.csrf }), status);

  // ── Sign-in ──────────────────────────────────────────────────────────────

  async function auth(req: Request, url: URL): Promise<Response> {
    if (url.pathname === "/auth/sign-in") {
      const error = url.searchParams.get("error");
      return respond(page("Sign in", html`${error ? html`<p class="bad">${error}</p>` : ""}<p>Operators sign in with Gustwork's own single sign-on.</p><p><a href="/auth/start">Sign in with SSO</a></p>`));
    }
    if (url.pathname === "/auth/start") {
      const { url: to, pending } = await deps.oidc.begin(sso, redirectUri, { providerId: "operator", returnTo: "/", test: false });
      return redirect(to, [cookie(PENDING_COOKIE, encryptSecret(JSON.stringify(pending)), { maxAge: 600, path: "/auth", sameSite: "Lax" })]);
    }
    if (url.pathname === "/auth/callback") {
      const clear = cookie(PENDING_COOKIE, "", { maxAge: 0, path: "/auth", sameSite: "Lax" });
      const sealed = cookies(req).get(PENDING_COOKIE);
      const fail = (why: string) => redirect(`/auth/sign-in?error=${encodeURIComponent(why)}`, [clear]);
      if (!sealed) return fail("The sign-in took too long or started elsewhere. Try again.");
      let claims: OidcClaims;
      try {
        claims = await deps.oidc.finish(sso, new URL(`${redirectUri}${url.search}`), JSON.parse(decryptSecret(sealed)) as OidcPending);
      } catch (e) {
        return fail(e instanceof Error ? e.message : "Sign-in failed.");
      }
      if (!claims.email || !claims.emailVerified) return fail("Our SSO didn't vouch for an email address.");
      if (!isOperator(claims.email, config.operators)) return fail(`${claims.email} is not an operator.`);
      const token = randomToken();
      await system.insert(operatorSessions).values({ email: claims.email.toLowerCase(), name: claims.name, tokenHash: hashToken(token), expiresAt: new Date(now().getTime() + SESSION_HOURS * 3_600_000) });
      return redirect("/", [clear, cookie(SESSION_COOKIE, token, { maxAge: SESSION_HOURS * 3600, sameSite: "Lax" })]);
    }
    return respond("Not found", 404);
  }

  // ── Pages ────────────────────────────────────────────────────────────────

  async function organizationsPage(op: Operator): Promise<Response> {
    const orgs = await system.select().from(organizations).orderBy(asc(organizations.createdAt));
    const load = await system
      .select({ org: runs.organizationId, status: runs.status, n: sql<number>`count(*)::int` })
      .from(runs)
      .where(inArray(runs.status, ["queued", "running"]))
      .groupBy(runs.organizationId, runs.status);
    const count = (org: string, status: string) => load.find((l) => l.org === org && l.status === status)?.n ?? 0;
    return view(
      op,
      "Organizations",
      html`<table><thead><tr><th>Organization</th><th>Address</th><th>Region</th><th>State</th><th>Queued</th><th>Running</th><th>Created</th></tr></thead><tbody>
      ${orgs.map(
        (o) => html`<tr><td><a href="/orgs/${o.id}">${o.name}</a></td><td>${o.slug ?? "—"}</td><td>${o.region ?? "—"}</td><td>${stateLabel(o)}</td>
        <td>${count(o.id, "queued")}</td><td>${count(o.id, "running")}</td><td>${o.createdAt}</td></tr>`,
      )}</tbody></table>`,
    );
  }

  async function organizationPage(op: Operator, id: string, notice?: string): Promise<Response> {
    const [org] = await system.select().from(organizations).where(eq(organizations.id, id));
    if (!org) return view(op, "Not found", html`<p>No such organization.</p>`, 404);
    const grants = await grantsOf(system, id);
    const mine = await activeGrant(system, id, op.email, now());
    let inside: Raw;
    if (mine) {
      const data = await withSupportAccess(system, { organizationId: id, operator: op.email, what: "people, workspaces and recent runs", base: deps.base, now: now() }, async (tx) => ({
        people: await tx.select({ name: users.name, email: users.email, role: users.role }).from(users).orderBy(asc(users.name)),
        workspaces: await tx.select({ name: workspaces.name, repo: workspaces.repo }).from(workspaces).orderBy(asc(workspaces.name)),
        runs: await tx
          .select({ id: runs.id, blueprint: runs.blueprint, status: runs.status, error: runs.error, createdAt: runs.createdAt })
          .from(runs)
          .orderBy(desc(runs.createdAt))
          .limit(25),
      }));
      inside = html`<h2>Inside the organization</h2>
        <p class="banner">You are looking under support access for case <strong>${mine.caseRef}</strong> (${mine.access === "write" ? "read and write" : "read-only"}, until ${mine.expiresAt}). Every page you open here is in the organization's audit log.</p>
        <h3>People</h3><table><thead><tr><th>Name</th><th>Email</th><th>Role</th></tr></thead><tbody>${data.people.map((p) => html`<tr><td>${p.name}</td><td>${p.email}</td><td>${p.role}</td></tr>`)}</tbody></table>
        <h3>Workspaces</h3><table><thead><tr><th>Name</th><th>Repository</th></tr></thead><tbody>${data.workspaces.map((w) => html`<tr><td>${w.name}</td><td>${w.repo}</td></tr>`)}</tbody></table>
        <h3>Recent runs</h3><table><thead><tr><th>Run</th><th>Blueprint</th><th>Status</th><th>Error</th><th>Started</th></tr></thead><tbody>${data.runs.map(
          (r) => html`<tr><td><code>${r.id.slice(0, 8)}</code></td><td>${r.blueprint}</td><td>${r.status}</td><td>${r.error ?? ""}</td><td>${r.createdAt}</td></tr>`,
        )}</tbody></table>`;
    } else {
      inside = html`<h2>Inside the organization</h2>
        <p class="muted">You can't see this organization's people, workspaces or runs without support access. Open it for a support case: it is limited in time, read-only unless you ask for more, and the organization's owners see it in their audit log.</p>
        <form method="post" action="/orgs/${id}/grants"><fieldset><legend>Open support access</legend>
          <input type="hidden" name="csrf" value="${op.csrf}">
          <label>Support case <input name="caseRef" required maxlength="200" placeholder="SUP-1234"></label>
          <label>Why you need access <textarea name="reason" required maxlength="1000" rows="2" cols="60"></textarea></label>
          <label>For <input name="hours" type="number" min="1" max="${SUPPORT_GRANT_MAX_HOURS}" value="${SUPPORT_GRANT_DEFAULT_HOURS}"> hours</label>
          <label>Access <select name="access"><option value="read">Read-only</option><option value="write">Read and write</option></select></label>
          <button>Open support access</button></fieldset></form>`;
    }
    const csrf = html`<input type="hidden" name="csrf" value="${op.csrf}">`;
    const actions = html`
      ${
        org.suspendedAt
          ? html`<form class="inline" method="post" action="/orgs/${id}/resume">${csrf}<button>Resume</button></form>`
          : html`<form class="inline" method="post" action="/orgs/${id}/suspend">${csrf}<input name="reason" required maxlength="300" placeholder="Reason, shown to its people"> <button>Suspend</button></form>`
      }
      ${org.deletionRequestedAt ? html` <form class="inline" method="post" action="/orgs/${id}/cancel-deletion">${csrf}<button>Cancel deletion</button></form>` : ""}`;
    return view(
      op,
      org.name,
      html`${notice ? html`<p class="banner">${notice}</p>` : ""}
      <table><tbody>
        <tr><th>Address</th><td>${org.slug ?? "—"}</td></tr>
        <tr><th>Region</th><td>${org.region ?? "—"}</td></tr>
        <tr><th>Created</th><td>${org.createdAt}</td></tr>
        <tr><th>State</th><td>${stateLabel(org)}${org.suspendedReason ? html` <span class="muted">(${org.suspendedReason})</span>` : ""}${org.purgeAfter ? html` <span class="bad">deleted on ${org.purgeAfter}</span>` : ""}</td></tr>
      </tbody></table>
      <p>${actions}</p>
      ${planSection(await planOverview(system, id), id, csrf)}
      ${await installationsOf(id)}
      <h2>Support grants</h2>
      ${
        grants.length
          ? html`<table><thead><tr><th>Case</th><th>Operator</th><th>Access</th><th>Until</th><th></th></tr></thead><tbody>${grants.map((g) => {
              const open = !g.endedAt && g.expiresAt > now();
              return html`<tr><td>${g.caseRef}<div class="muted">${g.reason}</div></td><td>${g.operatorEmail}</td><td>${g.access}</td>
                <td>${open ? html`<span class="warn">open</span> until ${g.expiresAt}` : g.endedAt ? html`ended by ${g.endedBy ?? "?"} ${g.endedAt}` : html`expired ${g.expiresAt}`}</td>
                <td>${open && g.operatorEmail === op.email ? html`<form class="inline" method="post" action="/orgs/${id}/grants/${g.id}/end">${csrf}<button>End</button></form>` : ""}</td></tr>`;
            })}</tbody></table>`
          : html`<p class="muted">None yet.</p>`
      }
      ${inside}`,
    );
  }

  /** An organization's GitHub App installations (hosted, HALL-50), linking to where they can be moved. */
  async function installationsOf(id: string): Promise<Raw> {
    const list = await system.select().from(githubInstallations).where(eq(githubInstallations.organizationId, id)).orderBy(asc(githubInstallations.account));
    return html`<h2>GitHub installations</h2>
      ${
        list.length
          ? html`<ul>${list.map((i) => html`<li><a href="/github#installation-${i.installationId}">${i.account}</a> <span class="muted">(${i.accountType === "User" ? "personal account" : "organization"}${i.suspendedAt ? ", suspended on GitHub" : ""})</span></li>`)}</ul>`
          : html`<p class="muted">None.</p>`
      }`;
  }

  /**
   * Every installation of the hosted GitHub App, claimed or not, and a form to move one (HALL-61).
   * Moving pauses the old holder's workspaces on that account and resumes the new holder's.
   */
  async function githubPage(op: Operator, notice?: { text: string; bad?: boolean }, status = 200): Promise<Response> {
    const [list, orgs] = await Promise.all([
      system
        .select({ i: githubInstallations, orgName: organizations.name })
        .from(githubInstallations)
        .leftJoin(organizations, eq(organizations.id, githubInstallations.organizationId))
        .orderBy(asc(githubInstallations.account), asc(githubInstallations.installationId)),
      system.select({ id: organizations.id, name: organizations.name, slug: organizations.slug }).from(organizations).orderBy(asc(organizations.name)),
    ]);
    const csrf = html`<input type="hidden" name="csrf" value="${op.csrf}">`;
    return view(
      op,
      "GitHub installations",
      html`${notice ? html`<p class="banner${notice.bad ? " bad" : ""}">${notice.text}</p>` : ""}
      <p class="muted">Installations of the shared GitHub App, as GitHub's webhooks reported them. Move one only after an owner of the GitHub account has agreed in writing: the organization that loses it has its workspaces on that account paused. Both organizations see the move in their audit log.</p>
      ${
        list.length
          ? html`<table><thead><tr><th>Installation</th><th>GitHub account</th><th>Organization</th><th>Claimed by</th><th>Move to</th></tr></thead><tbody>${list.map(
              ({ i, orgName }) => html`<tr id="installation-${i.installationId}"><td><code>${i.installationId}</code><div class="muted">since ${i.createdAt}</div></td>
              <td>${i.account} <span class="muted">(${i.accountType === "User" ? "personal account" : "organization"})</span>${i.suspendedAt ? html`<div class="warn">suspended on GitHub</div>` : ""}${i.senderLogin ? html`<div class="muted">installed by @${i.senderLogin}</div>` : ""}</td>
              <td>${i.organizationId ? html`<a href="/orgs/${i.organizationId}">${orgName ?? i.organizationId}</a>` : html`<span class="muted">unclaimed</span>`}</td>
              <td>${i.claimedByGithubLogin ? html`@${i.claimedByGithubLogin}` : html`<span class="muted">—</span>`}${i.claimedAt ? html`<div class="muted">${i.claimedAt}</div>` : ""}</td>
              <td><form method="post" action="/github/${i.installationId}/move">${csrf}
                <label>To <select name="to" required><option value="" disabled selected>Choose…</option>${i.organizationId ? html`<option value="unclaimed">Nobody (unclaimed)</option>` : ""}${orgs
                  .filter((o) => o.id !== i.organizationId)
                  .map((o) => html`<option value="${o.id}">${o.name}${o.slug ? ` (${o.slug})` : ""}</option>`)}</select></label>
                <label>Why, and who on GitHub agreed <input name="reason" required maxlength="500" size="30" placeholder="SUP-1234, @owner agreed"></label>
                <button>Move</button></form></td></tr>`,
            )}</tbody></table>`
          : html`<p class="muted">GitHub hasn't reported any installation yet.</p>`
      }`,
      status,
    );
  }

  async function systemPage(op: Operator): Promise<Response> {
    const [workers, [report], byStatus, oldest] = await Promise.all([
      system.select().from(sandboxWorkers).where(gt(sandboxWorkers.seenAt, new Date(now().getTime() - WORKER_QUIET_MS))),
      system.select().from(systemReports).orderBy(desc(systemReports.createdAt)).limit(1),
      system.select({ status: runs.status, n: sql<number>`count(*)::int` }).from(runs).groupBy(runs.status),
      system.select({ at: sql<Date | null>`min(${runs.createdAt})` }).from(runs).where(eq(runs.status, "queued")),
    ]);
    const queuedSince = oldest[0]?.at ? new Date(oldest[0].at) : null;
    return view(
      op,
      "Workers and queue",
      html`<h2>Queue</h2>
      <table><thead><tr><th>Status</th><th>Runs</th></tr></thead><tbody>${byStatus.map((s) => html`<tr><td>${s.status}</td><td>${s.n}</td></tr>`)}</tbody></table>
      <p>${queuedSince ? html`Oldest queued run waiting since ${queuedSince}.` : "Nothing is waiting."}</p>
      <h2>Sandbox workers</h2>
      ${
        workers.length
          ? html`<table><thead><tr><th>Worker</th><th>Provider</th><th>Isolation</th><th>Concurrency</th><th>Last seen</th></tr></thead><tbody>${workers.map(
              (w) => html`<tr><td>${w.workerId}</td><td>${w.capabilities.provider}</td><td>${w.capabilities.isolation}</td><td>${w.concurrency}</td><td>${w.seenAt}</td></tr>`,
            )}</tbody></table>`
          : html`<p class="bad">No worker has reported in the last two minutes.</p>`
      }
      <h2>System checks</h2>
      ${
        report
          ? html`<p class="muted">From ${report.createdAt}.</p><table><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>${report.checks.map(
              (c) => html`<tr><td>${c.title}</td><td class="${c.status === "fail" ? "bad" : c.status === "warn" ? "warn" : ""}">${c.status}</td><td>${c.detail}</td></tr>`,
            )}</tbody></table>`
          : html`<p class="muted">No report yet. Workers run the checks every hour.</p>`
      }`,
    );
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  async function act(op: Operator, path: string, form: FormData): Promise<Response> {
    const field = (k: string) => String(form.get(k) ?? "").trim();
    let m = /^\/orgs\/([^/]+)\/(grants|suspend|resume|cancel-deletion)$/.exec(path);
    if (m && isUuid(m[1])) {
      const id = m[1];
      try {
        if (m[2] === "grants") {
          await openSupportGrant(system, { organizationId: id, operator: op.email, caseRef: field("caseRef"), reason: field("reason"), hours: Number(field("hours")) || undefined, access: field("access") === "write" ? "write" : "read" }, now());
        } else if (m[2] === "suspend") {
          if (!field("reason")) throw new SupportAccessError("Say why: its people see the reason.");
          await suspendOrganization(system, id, op.email, field("reason"));
        } else if (m[2] === "resume") await resumeOrganization(system, id, op.email);
        else await cancelDeletion(system, id, op.email);
      } catch (e) {
        if (e instanceof SupportAccessError) return organizationPage(op, id, e.message);
        throw e;
      }
      return redirect(`/orgs/${id}`);
    }
    m = /^\/orgs\/([^/]+)\/plan$/.exec(path);
    if (m && isUuid(m[1])) {
      const id = m[1];
      let done: boolean | "unchanged";
      try {
        const overrides = Object.fromEntries(LIMIT_KEYS.map((k) => [k, field(k) === "" ? null : Number(field(k))])) as Record<(typeof LIMIT_KEYS)[number], number | null>;
        done = await setOrganizationPlan(system, id, op.email, { planId: field("planId"), overrides, note: field("note").slice(0, 1000) });
      } catch (e) {
        if (e instanceof SupportAccessError) return organizationPage(op, id, e.message);
        throw e;
      }
      if (!done) return view(op, "Not found", html`<p>No such organization.</p>`, 404);
      return done === "unchanged" ? organizationPage(op, id, "Nothing changed.") : redirect(`/orgs/${id}`);
    }
    m = /^\/github\/([1-9][0-9]{0,15})\/move$/.exec(path);
    if (m && Number.isSafeInteger(Number(m[1]))) {
      const to = field("to");
      const reason = field("reason").slice(0, 500);
      if (to !== "unclaimed" && !isUuid(to)) return githubPage(op, { text: "Choose where to move it.", bad: true }, 400);
      if (!reason) return githubPage(op, { text: "Say why, and who on GitHub agreed: both organizations see it in their audit log.", bad: true }, 400);
      const moved = await moveInstallation(system, Number(m[1]), to === "unclaimed" ? null : to, op.email, reason);
      if (!moved) return githubPage(op, { text: "Nothing moved: the installation or organization doesn't exist, or it is already there.", bad: true }, 404);
      return redirect(`/github#installation-${m[1]}`);
    }
    m = /^\/orgs\/([^/]+)\/grants\/([^/]+)\/end$/.exec(path);
    if (m && isUuid(m[1]) && isUuid(m[2])) {
      await endSupportGrant(system, m[2], operatorActor(op.email), m[1], now());
      return redirect(`/orgs/${m[1]}`);
    }
    return respond("Not found", 404);
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok", { headers: { "content-type": "text/plain" } });
    if (url.pathname.startsWith("/auth/") && url.pathname !== "/auth/sign-out") return auth(req, url);
    const op = await signedIn(req);
    if (!op) return req.method === "GET" ? redirect("/auth/sign-in") : respond("Your session has ended. Sign in again.", 401);
    if (req.method === "POST") {
      const form = await req.formData();
      if (!sameHash(String(form.get("csrf") ?? ""), op.csrf)) return respond("This form has expired. Go back, reload the page and try again.", 403);
      if (url.pathname === "/auth/sign-out") {
        await system.delete(operatorSessions).where(eq(operatorSessions.tokenHash, hashToken(op.token)));
        return redirect("/auth/sign-in", [cookie(SESSION_COOKIE, "", { maxAge: 0, sameSite: "Lax" })]);
      }
      return act(op, url.pathname, form);
    }
    if (req.method !== "GET") return respond("Method not allowed", 405);
    if (url.pathname === "/") return organizationsPage(op);
    if (url.pathname === "/system") return systemPage(op);
    if (url.pathname === "/github") return githubPage(op);
    const m = /^\/orgs\/([^/]+)$/.exec(url.pathname);
    if (m && isUuid(m[1])) return organizationPage(op, m[1]);
    return view(op, "Not found", html`<p>Nothing here.</p>`, 404);
  };
}

function stateLabel(o: { suspendedAt: Date | null; deletionRequestedAt: Date | null }): Raw {
  if (o.deletionRequestedAt) return html`<span class="bad">Being deleted</span>`;
  if (o.suspendedAt) return html`<span class="warn">Suspended</span>`;
  return html`Active`;
}

const limitValue = (n: number | null) => (n === null ? html`<span class="muted">no limit</span>` : n);

/** The organization's plan and limits, and the form that changes them (HALL-60). */
function planSection(p: PlanOverview, id: string, csrf: Raw): Raw {
  return html`<h2>Plan and limits</h2>
    <table><thead><tr><th>Limit</th><th>${p.planName} plan</th><th>Override</th><th>Applies</th></tr></thead><tbody>
    ${p.limits.map((l) => html`<tr><td>${l.label}</td><td>${limitValue(l.plan)}</td><td>${l.override === null ? html`<span class="muted">—</span>` : html`<strong>${l.override}</strong>`}</td><td>${limitValue(l.effective)}</td></tr>`)}
    </tbody></table>
    ${p.note ? html`<p class="muted">Note: ${p.note}</p>` : ""}
    <form method="post" action="/orgs/${id}/plan"><fieldset><legend>Change the plan or limits</legend>
      ${csrf}
      <label>Plan <select name="planId">${p.plans.map((x) => html`<option value="${x.id}"${x.id === p.planId ? html` selected` : ""}>${x.name}</option>`)}</select></label>
      ${p.limits.map(
        (l) => html`<label>${l.label} <input name="${l.key}" type="number" min="0" step="1" value="${l.override ?? ""}" placeholder="${l.plan === null ? "plan: no limit" : `plan: ${l.plan}`}"></label>`,
      )}
      <p class="muted">Leave a limit empty to use the plan's value. Runs and seats are checked against the new limits from the next run claim and the next invitation.</p>
      <label>Note <input name="note" maxlength="1000" size="60" value="${p.note}" placeholder="Why, e.g. a support case or contract"></label>
      <button>Save plan and limits</button></fieldset></form>`;
}
