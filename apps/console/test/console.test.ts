/**
 * HALL-54: the operator console. On PGlite with the real migrations: the console's system handle
 * is the superuser, and reads under a support grant go through gustwork_app, as on hosted.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { OidcClaims, OidcPending } from "@gustwork/auth";
import { atConcurrencyLimit, auditEvents, claimInstallation, githubInstallations, installationRoute, organizationPlans, recordInstallation, organizations, runs, scopedDb, seatProblem, supportGrants, users, workspaces, type Db } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { createConsole, SESSION_COOKIE } from "../src/app";
import { consoleConfig, isOperator, type ConsoleConfig } from "../src/config";

process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");

const config: ConsoleConfig = { url: "https://console.gustwork.test", oidc: { issuer: "https://sso.gustwork.test", clientId: "c", clientSecret: "s" }, operators: ["@gustwork.test", "contractor@elsewhere.test"], port: 0 };

describe("console settings", () => {
  const ok = { GUSTWORK_HOSTED: "1", GUSTWORK_CONSOLE_URL: "https://console.gustwork.test/", GUSTWORK_OPERATOR_OIDC_ISSUER: "https://sso", GUSTWORK_OPERATOR_OIDC_CLIENT_ID: "c", GUSTWORK_OPERATOR_OIDC_CLIENT_SECRET: "s", GUSTWORK_OPERATORS: "@gustwork.test, Ana@Elsewhere.test", GUSTWORK_SYSTEM_DATABASE_URL: "postgres://x" };

  it("starts only on hosted, with our SSO, a list of operators and the system connection", () => {
    expect(consoleConfig(ok)).toMatchObject({ ok: true, config: { url: "https://console.gustwork.test", operators: ["@gustwork.test", "ana@elsewhere.test"] } });
    const { GUSTWORK_HOSTED: _, ...selfHosted } = ok;
    expect(consoleConfig(selfHosted)).toMatchObject({ ok: false, problems: [expect.stringMatching(/only for hosted/)] });
    expect(consoleConfig({ ...ok, GUSTWORK_OPERATOR_OIDC_CLIENT_SECRET: "" })).toMatchObject({ ok: false });
    expect(consoleConfig({ ...ok, GUSTWORK_OPERATORS: "" })).toMatchObject({ ok: false });
    expect(consoleConfig({ ...ok, GUSTWORK_CONSOLE_URL: "http://console.example" })).toMatchObject({ ok: false });
    expect(consoleConfig({ ...ok, GUSTWORK_SYSTEM_DATABASE_URL: "" })).toMatchObject({ ok: false });
  });

  it("lets in listed addresses and domains only", () => {
    expect(isOperator("ops@gustwork.test", config.operators)).toBe(true);
    expect(isOperator("OPS@GUSTWORK.TEST", config.operators)).toBe(true);
    expect(isOperator("contractor@elsewhere.test", config.operators)).toBe(true);
    expect(isOperator("someone@elsewhere.test", config.operators)).toBe(false);
    expect(isOperator("ops@evil-gustwork.test", config.operators)).toBe(false);
    expect(isOperator("ops@sub.gustwork.test", config.operators)).toBe(false);
    expect(isOperator(null, config.operators)).toBe(false);
  });
});

describe("operator console (Postgres)", { timeout: 120_000 }, () => {
  let pg: PGlite;
  let system: Db;
  let acme: string;
  let clock = new Date();
  let claims: OidcClaims = { subject: "1", email: "ops@gustwork.test", emailVerified: true, name: "Ops" };
  let handle: (req: Request) => Promise<Response>;

  const get = (path: string, cookie?: string) => handle(new Request(`${config.url}${path}`, { headers: cookie ? { cookie } : {} }));
  const post = (path: string, fields: Record<string, string>, cookie?: string) =>
    handle(new Request(`${config.url}${path}`, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) } }));
  const csrfOf = async (res: Response) => /name="csrf" value="([0-9a-f]+)"/.exec(await res.text())?.[1] ?? "";

  async function signIn(): Promise<string> {
    const start = await get("/auth/start");
    const pending = /gustwork_operator_oidc=([^;]+)/.exec(start.headers.getSetCookie().join("\n"))![1]!;
    const back = await get("/auth/callback?code=x&state=y", `gustwork_operator_oidc=${pending}`);
    const session = /gustwork_operator=([^;]+)/.exec(back.headers.getSetCookie().join("\n"))?.[1];
    if (!session) throw new Error(`sign-in failed: ${decodeURIComponent(back.headers.get("location") ?? "")}`);
    return `${SESSION_COOKIE}=${session}`;
  }

  beforeAll(async () => {
    pg = await migratedPglite();
    system = pgliteSystemDb(pg);
    const [org] = await system.insert(organizations).values({ name: "Acme", slug: "acme", region: "eu", setupCompletedAt: new Date() }).returning();
    acme = org!.id;
    await system.insert(users).values({ organizationId: acme, name: "Ana", email: "ana@acme.test", role: "owner" });
    const [ws] = await system.insert(workspaces).values({ organizationId: acme, name: "API", repo: "acme/secret-api" }).returning();
    await system.insert(runs).values({ organizationId: acme, workspaceId: ws!.id, blueprint: "implement-stack", model: "m", harness: "auto", status: "queued" });
    handle = createConsole({
      config,
      system,
      base: pglitePool(pg),
      now: () => clock,
      oidc: {
        begin: async (_s, redirectUri, p) => ({ url: `https://sso.gustwork.test/authorize?redirect_uri=${encodeURIComponent(redirectUri)}`, pending: { ...p, state: "y", nonce: "n", verifier: "v" } as OidcPending }),
        finish: async () => claims,
      },
    });
    // Migrating a fresh PGlite takes several seconds when the whole monorepo's tests run at once.
  }, 120_000);

  it("sends anyone without a session to sign in, and refuses their forms", async () => {
    expect((await get("/")).headers.get("location")).toBe("/auth/sign-in");
    expect((await post(`/orgs/${acme}/suspend`, { reason: "x" })).status).toBe(401);
    expect((await get("/", `${SESSION_COOKIE}=forged`)).headers.get("location")).toBe("/auth/sign-in");
  });

  it("signs in only operators our SSO vouches for", async () => {
    claims = { subject: "2", email: "someone@elsewhere.test", emailVerified: true, name: null };
    await expect(signIn()).rejects.toThrow(/not an operator/);
    claims = { subject: "3", email: "ops@gustwork.test", emailVerified: false, name: null };
    await expect(signIn()).rejects.toThrow(/didn/);
    claims = { subject: "1", email: "ops@gustwork.test", emailVerified: true, name: "Ops" };
    expect(await signIn()).toMatch(/^gustwork_operator=/);
    // A callback without the pending cookie from /auth/start goes nowhere.
    expect((await get("/auth/callback?code=x&state=y")).headers.get("location")).toMatch(/error=/);
  });

  it("lists organizations, but shows nothing inside one without an open grant", async () => {
    const cookie = await signIn();
    const list = await (await get("/", cookie)).text();
    expect(list).toContain("Acme");
    const org = await (await get(`/orgs/${acme}`, cookie)).text();
    expect(org).toContain("Open support access");
    expect(org).not.toContain("ana@acme.test");
    expect(org).not.toContain("secret-api");
    // And nothing was written to the organization's log: nobody looked.
    expect(await system.select().from(auditEvents).where(eq(auditEvents.organizationId, acme))).toEqual([]);
  });

  it("opens access for a case: then the data is readable, and the owner sees the grant and each look in the audit log", async () => {
    const cookie = await signIn();
    const csrf = await csrfOf(await get(`/orgs/${acme}`, cookie));
    expect((await post(`/orgs/${acme}/grants`, { caseRef: "SUP-1", reason: "Run stuck", hours: "2", csrf: "wrong" }, cookie)).status).toBe(403);
    expect(await system.select().from(supportGrants)).toEqual([]);

    expect((await post(`/orgs/${acme}/grants`, { caseRef: "SUP-1", reason: "Run stuck", hours: "2", csrf }, cookie)).status).toBe(303);
    const org = await (await get(`/orgs/${acme}`, cookie)).text();
    expect(org).toContain("ana@acme.test");
    expect(org).toContain("secret-api");
    expect(org).toMatch(/support access for case <strong>SUP-1<\/strong> \(read-only/);
    const log = await system.select().from(auditEvents).where(eq(auditEvents.organizationId, acme));
    expect(log.map((e) => e.action).sort()).toEqual(["support.opened", "support.viewed"]);
    expect(log[0]!.actorName).toBe("Gustwork support (ops@gustwork.test)");

    // Another operator still needs their own grant.
    claims = { subject: "9", email: "other@gustwork.test", emailVerified: true, name: null };
    const other = await signIn();
    claims = { subject: "1", email: "ops@gustwork.test", emailVerified: true, name: "Ops" };
    expect(await (await get(`/orgs/${acme}`, other)).text()).not.toContain("ana@acme.test");
  });

  it("shows nothing again once the grant has expired", async () => {
    const cookie = await signIn();
    clock = new Date(Date.now() + 3 * 3_600_000);
    try {
      expect(await (await get(`/orgs/${acme}`, cookie)).text()).not.toContain("ana@acme.test");
    } finally {
      clock = new Date();
    }
  });

  it("suspends and resumes an organization, with a reason, in its audit log", async () => {
    const cookie = await signIn();
    const csrf = await csrfOf(await get(`/orgs/${acme}`, cookie));
    expect((await post(`/orgs/${acme}/suspend`, { reason: "", csrf }, cookie)).status).toBe(200);
    expect((await post(`/orgs/${acme}/suspend`, { reason: "Abuse report <script>", csrf }, cookie)).status).toBe(303);
    const page = await (await get(`/orgs/${acme}`, cookie)).text();
    expect(page).toContain("Suspended");
    expect(page).toContain("Abuse report &lt;script&gt;");
    expect((await post(`/orgs/${acme}/resume`, { csrf }, cookie)).status).toBe(303);
    const [org] = await system.select().from(organizations).where(eq(organizations.id, acme));
    expect(org!.suspendedAt).toBeNull();
  });

  it("changes the plan and sets and clears a limit override, logged with old and new values; the next checks use them", async () => {
    const cookie = await signIn();
    const asAcme = scopedDb(pglitePool(pg), () => acme);
    const before = await (await get(`/orgs/${acme}`, cookie)).text();
    expect(before).toContain("Plan and limits");
    expect(before).toMatch(/<option value="trial" selected>Trial<\/option>/);
    const csrf = await csrfOf(await get(`/orgs/${acme}`, cookie));
    const blank = { concurrentRuns: "", sandboxHours: "", storageGb: "", codeSearchRepos: "", seats: "" };
    // Ana takes one of the trial's five seats; one run is queued and none running.
    expect(await seatProblem(asAcme, 1, { hosted: true })).toBeNull();

    expect((await post(`/orgs/${acme}/plan`, { planId: "team", ...blank, seats: "1", concurrentRuns: "0", note: "SUP-7 <b>", csrf: "wrong" }, cookie)).status).toBe(403);
    expect(await system.select().from(organizationPlans)).toEqual([]);
    expect(await (await post(`/orgs/${acme}/plan`, { planId: "team", ...blank, seats: "-1", csrf }, cookie)).text()).toMatch(/whole number/);
    expect(await (await post(`/orgs/${acme}/plan`, { planId: "gold", ...blank, csrf }, cookie)).text()).toMatch(/no plan/);
    expect(await system.select().from(organizationPlans)).toEqual([]);

    expect((await post(`/orgs/${acme}/plan`, { planId: "team", ...blank, seats: "1", concurrentRuns: "0", note: "SUP-7 <b>", csrf }, cookie)).status).toBe(303);
    const [row] = await system.select().from(organizationPlans).where(eq(organizationPlans.organizationId, acme));
    expect(row).toMatchObject({ planId: "team", seats: 1, concurrentRuns: 0, sandboxHours: null, note: "SUP-7 <b>" });
    // The new limits apply at once: the next seat check and the next run claim read them.
    expect(await seatProblem(asAcme, 1, { hosted: true })).toMatch(/1 seat and 1 is taken/);
    expect(await atConcurrencyLimit(asAcme, { hosted: true })).toBe(true);
    const page = await (await get(`/orgs/${acme}`, cookie)).text();
    expect(page).toMatch(/<option value="team" selected>Team<\/option>/);
    expect(page).toContain("SUP-7 &lt;b&gt;");

    const [changed] = await system.select().from(auditEvents).where(and(eq(auditEvents.organizationId, acme), eq(auditEvents.action, "organization.plan_changed")));
    expect(changed!.actorName).toBe("Gustwork support (ops@gustwork.test)");
    expect(changed!.changes).toEqual([
      { field: "Plan", before: "Trial", after: "Team" },
      { field: "Concurrent runs override", before: null, after: "0" },
      { field: "Seats override", before: null, after: "1" },
    ]);

    // Clearing one override: the plan's value (Team: no seat limit) applies again, the other stays.
    expect((await post(`/orgs/${acme}/plan`, { planId: "team", ...blank, concurrentRuns: "0", note: "SUP-7 <b>", csrf }, cookie)).status).toBe(303);
    expect(await seatProblem(asAcme, 1, { hosted: true })).toBeNull();
    expect(await atConcurrencyLimit(asAcme, { hosted: true })).toBe(true);
    const log = await system.select().from(auditEvents).where(and(eq(auditEvents.organizationId, acme), eq(auditEvents.action, "organization.plan_changed")));
    expect(log.map((e) => e.changes)).toContainEqual([{ field: "Seats override", before: "1", after: null }]);
    // Saving the same values again writes nothing.
    expect(await (await post(`/orgs/${acme}/plan`, { planId: "team", ...blank, concurrentRuns: "0", note: "SUP-7 <b>", csrf }, cookie)).text()).toContain("Nothing changed.");
    expect(await system.select().from(auditEvents).where(eq(auditEvents.action, "organization.plan_changed"))).toHaveLength(2);
  });

  it("gustwork_app still can't write organization_plans, even for its own organization", async () => {
    const asAcme = scopedDb(pglitePool(pg), () => acme);
    const denied = async (p: PromiseLike<unknown>) => {
      const err = await Promise.resolve(p).then(() => null, (e: Error & { cause?: Error }) => `${e.message} ${e.cause?.message ?? ""}`);
      expect(err).toMatch(/permission denied/);
    };
    await denied(asAcme.update(organizationPlans).set({ seats: 1000 }));
    await denied(asAcme.insert(organizationPlans).values({ organizationId: acme, planId: "team" }).onConflictDoNothing());
    await denied(asAcme.delete(organizationPlans));
    expect((await system.select().from(organizationPlans).where(eq(organizationPlans.organizationId, acme)))[0]!.seats).toBeNull();
  });

  it("moves a GitHub installation between organizations, or frees one, audited on both with the operator's reason; workspaces pause and resume", async () => {
    const cookie = await signIn();
    const as = (org: string | null) => scopedDb(pglitePool(pg), () => org);
    const [globex] = await system.insert(organizations).values({ name: "Globex", slug: "globex" }).returning();
    const [ws] = await system.insert(workspaces).values({ organizationId: globex!.id, name: "Web", repo: "x-corp/web" }).returning();
    await recordInstallation(as(null), { installationId: 31, account: { id: 931, login: "x-corp", type: "Organization" }, sender: { id: 5, login: "dev" }, suspendedAt: null });
    expect(await claimInstallation(as(acme), 31, 931, { id: 6, login: "x-owner" }, null)).toBe("claimed");

    const list = await (await get("/github", cookie)).text();
    expect(list).toContain("x-corp");
    expect(list).toContain("installed by @dev");
    expect(list).toContain("@x-owner");
    expect(await (await get(`/orgs/${acme}`, cookie)).text()).toContain('href="/github#installation-31"');
    const csrf = await csrfOf(await get("/github", cookie));

    expect((await post("/github/31/move", { to: globex!.id, reason: "SUP-9", csrf: "wrong" }, cookie)).status).toBe(403);
    expect((await post("/github/31/move", { to: globex!.id, reason: "", csrf }, cookie)).status).toBe(400);
    expect((await post("/github/31/move", { to: "not-an-org", reason: "SUP-9", csrf }, cookie)).status).toBe(400);
    expect((await post("/github/999/move", { to: globex!.id, reason: "SUP-9", csrf }, cookie)).status).toBe(404);
    expect((await post("/github/31/move", { to: acme, reason: "SUP-9", csrf }, cookie)).status).toBe(404);
    expect(await installationRoute(as(null), 31)).toBe(acme);

    expect((await post("/github/31/move", { to: globex!.id, reason: "SUP-9, @x-owner agreed", csrf }, cookie)).status).toBe(303);
    expect(await installationRoute(as(null), 31)).toBe(globex!.id);
    const [row] = await system.select().from(githubInstallations).where(eq(githubInstallations.installationId, 31));
    expect(row).toMatchObject({ organizationId: globex!.id, claimedByGithubLogin: null });
    for (const [org, direction] of [
      [acme, "out"],
      [globex!.id, "in"],
    ] as const) {
      const [e] = await system.select().from(auditEvents).where(and(eq(auditEvents.organizationId, org), eq(auditEvents.action, "github.installation_moved")));
      expect(e).toMatchObject({ actorName: "Gustwork support (ops@gustwork.test)", data: { direction, operator: "ops@gustwork.test", reason: "SUP-9, @x-owner agreed" } });
    }

    // Freed: Globex's workspace on x-corp is paused and its events go nowhere.
    expect((await post("/github/31/move", { to: "unclaimed", reason: "SUP-10", csrf }, cookie)).status).toBe(303);
    expect(await installationRoute(as(null), 31)).toBeNull();
    expect((await system.select().from(workspaces).where(eq(workspaces.id, ws!.id)))[0]!.githubPausedAt).not.toBeNull();
    // And back: resumed.
    expect((await post("/github/31/move", { to: globex!.id, reason: "SUP-11", csrf }, cookie)).status).toBe(303);
    expect((await system.select().from(workspaces).where(eq(workspaces.id, ws!.id)))[0]!.githubPausedAt).toBeNull();
    expect(await (await get("/github", cookie)).text()).toContain(`href="/orgs/${globex!.id}">Globex`);
  });

  it("shows workers and the queue", async () => {
    const cookie = await signIn();
    const text = await (await get("/system", cookie)).text();
    expect(text).toContain("queued");
    expect(text).toContain("No worker has reported");
  });

  it("signs out", async () => {
    const cookie = await signIn();
    const csrf = await csrfOf(await get("/", cookie));
    expect((await post("/auth/sign-out", { csrf }, cookie)).headers.get("location")).toBe("/auth/sign-in");
    expect((await get("/", cookie)).headers.get("location")).toBe("/auth/sign-in");
  });
});
