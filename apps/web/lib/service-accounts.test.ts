/**
 * Service accounts with scoped, expiring tokens for CI (HALL-106, gustwork#189), against a real
 * Postgres: PGlite with Gustwork's migrations and row-level security, connected as the web app is.
 * Requests go through the real `api()` wrapper and routes; changes through the real server actions.
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "" as string, sessionToken: "" as string, pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {}, updateTag: () => {}, refresh: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { digest: "NEXT_REDIRECT" });
  },
  notFound: () => {
    throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
  },
  unstable_rethrow: () => {},
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "gustwork_session" ? { value: state.sessionToken } : undefined),
    getAll: () => [],
    set: () => {},
    delete: () => {},
    has: () => false,
  }),
  headers: async () => new Headers({ host: "acme.gustwork.test", "x-gustwork-path": "/" }),
}));
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {} }));
vi.mock("@/lib/db", async () => {
  const { contextDb, explicitOrganization } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  const current = async () => {
    const set = explicitOrganization();
    return set === undefined ? state.org : set;
  };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: current, requestOrganizationId: async () => state.org };
});
vi.mock("@gustwork/db", async (orig) => {
  const real = await orig<typeof import("@gustwork/db")>();
  const { pglitePool } = await import("@gustwork/db/testing");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = () => pglitePool(state.pg as PGlite);
  return {
    ...real,
    resolverDb: () => drizzle(pool() as never, { schema: real.schema }),
    orgDb: (id: string) => real.scopedDb(pool(), () => id),
    resolve: (kind: Parameters<typeof real.resolve>[0], key: string) => real.resolve(kind, key, pool()),
  };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { eq } = await import("drizzle-orm");
const { createHash } = await import("node:crypto");
const people = await import("@/app/(app)/admin/people/actions");
const sa = await import("@/app/(app)/admin/people/service-accounts/actions");
const me = await import("@/app/api/v1/me/route");
const deployments = await import("@/app/api/v1/deployments/route");
const testMaps = await import("@/app/api/v1/test-maps/route");
const runsRoute = await import("@/app/api/v1/runs/route");
const runRoute = await import("@/app/api/v1/runs/[runId]/route");
const config = await import("@/app/api/v1/admin/config/route");

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const DAY = 86_400_000;
const SHA = "a".repeat(40);
let system: ReturnType<typeof pgliteSystemDb>;
let ids: { owner: string; admin: string; team: string; web: string; api: string };

type Route = (req: Request, ctx: unknown) => Promise<Response>;
const call = async (route: Route, t: string, method = "GET", path = "/api/v1/me", body?: unknown, ctx: unknown = {}) => {
  const res = await route(new Request(`https://acme.gustwork.test${path}`, { method, headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), ctx);
  return { status: res.status, body: (await res.json()) as { error?: string; message?: string } & Record<string, unknown> };
};
const report = (repo = "acme/web") => ({ repo, sha: SHA, environment: "production", status: "success" });
let sessionN = 0;
const signInAs = async (userId: string) => {
  state.sessionToken = `session-${userId}-${++sessionN}-${"x".repeat(20)}`;
  await system.insert(s.authSessions).values({ organizationId: state.org, userId, tokenHash: hash(state.sessionToken), expiresAt: new Date(Date.now() + DAY) });
};
const audits = async (action: string) => system.select().from(s.auditEvents).where(eq(s.auditEvents.action, action));
/** An action that ends in a redirect: thrown past `attempt`, or caught by it (redirect is mocked as a plain throw). */
const redirects = async (p: Promise<unknown>) => {
  const r = await p.then(
    (v) => v as { error?: string },
    (e: Error) => ({ error: e.message }),
  );
  expect(r.error).toMatch(/NEXT_REDIRECT/);
};
const form = (entries: [string, string][]) => {
  const fd = new FormData();
  for (const [k, v] of entries) fd.append(k, v);
  return fd;
};

/** Creates a service account through the action (which redirects to its page) and returns its id. */
async function account(scopes: string[], name = "Deploy system") {
  await redirects(sa.createServiceAccount(form([["name", name], ["ownerTeamId", ids.team], ...scopes.map((x): [string, string] => ["scope", x])])));
  const [row] = await system.select().from(s.serviceAccounts).where(eq(s.serviceAccounts.name, name));
  return row!.id;
}

async function token(accountId: string, opts: { days?: number; workspaces?: string[] } = {}) {
  const fd = form([["name", "GitHub Actions"], ["days", String(opts.days ?? 90)], ["reach", opts.workspaces ? "some" : "all"], ...(opts.workspaces ?? []).map((w): [string, string] => ["workspace", w])]);
  const r = await sa.createServiceAccountToken(accountId, fd);
  if (!r.ok) throw new Error(r.error);
  const [row] = await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.tokenHash, hash(r.data.token)));
  return { token: r.data.token, id: row!.id };
}

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
}, 120_000);

beforeEach(async () => {
  await system.delete(s.organizations);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
  const [owner] = await system.insert(s.users).values({ organizationId: org!.id, name: "Olu", email: "olu@acme.com", role: "owner" }).returning();
  const [admin] = await system.insert(s.users).values({ organizationId: org!.id, name: "Kim", email: "kim@acme.com", role: "admin" }).returning();
  const [team] = await system.insert(s.teams).values({ organizationId: org!.id, name: "Platform" }).returning();
  const [web] = await system.insert(s.workspaces).values({ organizationId: org!.id, name: "web", repo: "acme/web", teamId: team!.id }).returning();
  const [api] = await system.insert(s.workspaces).values({ organizationId: org!.id, name: "api", repo: "acme/api", teamId: team!.id }).returning();
  ids = { owner: owner!.id, admin: admin!.id, team: team!.id, web: web!.id, api: api!.id };
  await signInAs(owner!.id);
});

describe("service accounts", { timeout: 30_000 }, () => {
  it("with only deployments:write, reports a deployment and is refused on /api/v1/admin/config", async () => {
    const t = await token(await account(["deployments:write"]));
    expect(t.token).toMatch(/^gustwork_svc_/);
    const ok = await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report());
    expect(ok.status).toBe(200);
    expect(await system.select().from(s.deployments)).toHaveLength(1);

    expect(await call(config.GET as Route, t.token, "GET", "/api/v1/admin/config")).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });
    expect(await call(config.PUT as Route, t.token, "PUT", "/api/v1/admin/config", { config: {} })).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });
    // Routes that take no service account refuse it too: it never acts as a person.
    expect(await call(me.GET as Route, t.token)).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });
    expect(await call(runsRoute.GET as Route, t.token, "GET", "/api/v1/runs")).toMatchObject({ status: 403 });
    const [used] = await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.id, t.id));
    expect(used!.lastUsedAt).not.toBeNull();
  });

  it("config:read exports the configuration, audited as the service account, but not with a token limited to workspaces", async () => {
    const id = await account(["config:read"]);
    const all = await token(id);
    expect((await call(config.GET as Route, all.token, "GET", "/api/v1/admin/config")).status).toBe(200);
    const [event] = await audits("config.exported");
    expect(event).toMatchObject({ actorId: id, actorName: "Deploy system (service account)", actorKind: "system", source: "cli" });
    const some = await token(id, { workspaces: [ids.web] });
    expect(await call(config.GET as Route, some.token, "GET", "/api/v1/admin/config")).toMatchObject({ status: 403, body: { error: "forbidden" } });
  });

  it.each([
    ["unknown", `gustwork_svc_${"x".repeat(43)}`],
    ["cut off", "gustwork_svc_abc"],
    ["mistyped", `gustwork_svc_${"x".repeat(42)}.`],
  ])("tells the reader of a pipeline log where to get a valid token: %s", async (_, bad) => {
    const r = await call(deployments.POST as Route, bad, "POST", "/api/v1/deployments", report());
    expect(r).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect(r.body.message).toBe("This service account token isn't valid: it may be revoked, mistyped, or from another Gustwork. Create or rotate one under Settings > People > Service accounts.");
  });

  it("still tells a person with a bad CLI token to log in", async () => {
    const r = await call(me.GET as Route, `gustwork_${"x".repeat(43)}`);
    expect(r).toMatchObject({ status: 401, body: { message: "Not logged in. Run gustwork login." } });
  });

  it("refuses a token past its expiry with 401", async () => {
    const t = await token(await account(["deployments:write"]));
    await system.update(s.serviceAccountTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(s.serviceAccountTokens.id, t.id));
    expect(await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).toMatchObject({ status: 401, body: { error: "token_expired" } });
  });

  it("only offers lifetimes up to a year", async () => {
    const id = await account(["deployments:write"]);
    expect(await sa.createServiceAccountToken(id, form([["days", "400"]]))).toMatchObject({ ok: false, field: "days" });
    const t = await token(id, { days: 365 });
    const [row] = await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.id, t.id));
    expect(Math.round((row!.expiresAt.getTime() - Date.now()) / DAY)).toBe(365);
  });

  it("rotation issues a new token, keeps the old one for 24 hours, and is audited", async () => {
    const id = await account(["deployments:write"]);
    const old = await token(id, { days: 30, workspaces: [ids.web] });
    const r = await sa.rotateServiceAccountToken(id, old.id);
    if (!r.ok) throw new Error(r.error);
    for (const t of [old.token, r.data.token]) expect((await call(deployments.POST as Route, t, "POST", "/api/v1/deployments", report())).status).toBe(200);

    const [before] = await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.id, old.id));
    expect(before!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + DAY);
    expect(before!.expiresAt.getTime()).toBeGreaterThan(Date.now() + DAY - 60_000);
    const [fresh] = await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.tokenHash, hash(r.data.token)));
    expect(fresh).toMatchObject({ workspaceIds: [ids.web], name: before!.name });
    expect(before!.replacedBy).toBe(fresh!.id);
    expect(Math.round((fresh!.expiresAt.getTime() - Date.now()) / DAY)).toBe(30);

    const [event] = await audits("service_account.token_rotated");
    expect(event).toMatchObject({ actorId: ids.owner, targetId: old.id, data: { serviceAccountId: id, replacedBy: fresh!.id } });
    // Rotating the old one again is refused; after the overlap it stops.
    expect(await sa.rotateServiceAccountToken(id, old.id)).toMatchObject({ ok: false });
    await system.update(s.serviceAccountTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(s.serviceAccountTokens.id, old.id));
    expect((await call(deployments.POST as Route, old.token, "POST", "/api/v1/deployments", report())).status).toBe(401);
    expect((await call(deployments.POST as Route, r.data.token, "POST", "/api/v1/deployments", report())).status).toBe(200);
  });

  it("removing a person, the one who created it included, never breaks a service account's token", async () => {
    await signInAs(ids.admin);
    const id = await account(["deployments:write"]);
    const t = await token(id);
    await signInAs(ids.owner);
    await redirects(people.removeMember(ids.admin, form([["runs", "keep"]])));
    expect((await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).status).toBe(200);
    // Even erased from the database, as an erasure does.
    await system.delete(s.users).where(eq(s.users.id, ids.admin));
    expect((await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).status).toBe(200);
    const [row] = await system.select().from(s.serviceAccounts).where(eq(s.serviceAccounts.id, id));
    expect(row!.createdBy).toBeNull();
  });

  it("deleting its owner team disables it, audited; it can be enabled again with a new owner", async () => {
    const id = await account(["deployments:write"]);
    const t = await token(id);
    await redirects(people.deleteTeam(ids.team, form([[`ws:${ids.web}`, ""], [`ws:${ids.api}`, ""]])));
    expect(await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).toMatchObject({ status: 401, body: { error: "account_disabled" } });
    const [row] = await system.select().from(s.serviceAccounts).where(eq(s.serviceAccounts.id, id));
    expect(row).toMatchObject({ ownerTeamId: null });
    expect(row!.disabledAt).not.toBeNull();
    const [event] = await audits("service_account.disabled");
    expect(event).toMatchObject({ targetId: id, data: { reason: "owner_team_deleted", team: "Platform" } });

    expect(await sa.setServiceAccountEnabled(id, true)).toMatchObject({ ok: false });
    const [ops] = await system.insert(s.teams).values({ organizationId: state.org, name: "Ops" }).returning();
    expect(await sa.updateServiceAccount(id, form([["name", "Deploy system"], ["ownerTeamId", ops!.id], ["scope", "deployments:write"]]))).toMatchObject({ ok: true });
    expect(await sa.setServiceAccountEnabled(id, true)).toMatchObject({ ok: true });
    expect((await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).status).toBe(200);
  });

  it("a token limited to workspaces reaches only those", async () => {
    const id = await account(["deployments:write", "test-maps:write", "runs:read"]);
    const t = await token(id, { workspaces: [ids.web] });
    expect((await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report("acme/web"))).status).toBe(200);
    expect(await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report("acme/api"))).toMatchObject({ status: 403, body: { error: "forbidden" } });

    const map = { version: 1, tests: { "a.test.ts": ["src/a.ts"] } };
    expect((await call(testMaps.POST as Route, t.token, "POST", "/api/v1/test-maps", { workspace: "web", commit: SHA, map })).status).toBe(201);
    expect((await call(testMaps.POST as Route, t.token, "POST", "/api/v1/test-maps", { workspace: "api", commit: SHA, map })).status).toBe(404);
    const [uploaded] = await audits("workspace.test_map_uploaded");
    expect(uploaded).toMatchObject({ actorId: id, actorKind: "system", data: { via: "GitHub Actions" } });

    const [webRun] = await system.insert(s.runs).values({ organizationId: state.org, workspaceId: ids.web, blueprint: "plan", model: "m", harness: "h", createdBy: ids.owner, status: "running" }).returning();
    const [apiRun] = await system.insert(s.runs).values({ organizationId: state.org, workspaceId: ids.api, blueprint: "plan", model: "m", harness: "h", createdBy: ids.owner, status: "running" }).returning();
    const list = await call(runsRoute.GET as Route, t.token, "GET", "/api/v1/runs");
    expect((list.body as unknown as { id: string }[]).map((r) => r.id)).toEqual([webRun!.id]);
    const ctx = (runId: string) => ({ params: Promise.resolve({ runId }) });
    expect((await call(runRoute.GET as Route, t.token, "GET", `/api/v1/runs/${webRun!.id}`, undefined, ctx(webRun!.id))).status).toBe(200);
    expect((await call(runRoute.GET as Route, t.token, "GET", `/api/v1/runs/${apiRun!.id}`, undefined, ctx(apiRun!.id))).status).toBe(404);
  });

  it("revoking a token stops it at once; a second revoke records nothing", async () => {
    const id = await account(["deployments:write"]);
    const t = await token(id);
    expect(await sa.revokeServiceAccountToken(id, t.id)).toMatchObject({ ok: true });
    expect(await sa.revokeServiceAccountToken(id, t.id)).toMatchObject({ ok: true });
    expect(await call(deployments.POST as Route, t.token, "POST", "/api/v1/deployments", report())).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect(await audits("service_account.token_revoked")).toHaveLength(1);
  });

  it("only organization admins manage service accounts", async () => {
    const [member] = await system.insert(s.users).values({ organizationId: state.org, name: "Lee", email: "lee@acme.com", role: "member" }).returning();
    await signInAs(member!.id);
    expect(await sa.createServiceAccount(form([["name", "Sneaky"], ["ownerTeamId", ids.team], ["scope", "config:read"]]))).toMatchObject({ ok: false, forbidden: true });
  });

  it("never gives an account more than the person holds: Manage members alone can't hand out scopes", async () => {
    // Made by the owner before: an account whose scopes stand in for Manage workspaces and every config section.
    const strong = await account(["deployments:write", "config:read"], "Strong");
    const old = await token(strong);
    const [role] = await system.insert(s.roles).values({ organizationId: state.org, name: "People admin", basedOn: "member", permissions: ["manage_members"] }).returning();
    const [lee] = await system.insert(s.users).values({ organizationId: state.org, name: "Lee", email: "lee@acme.com", role: role!.id }).returning();
    await signInAs(lee!.id);
    const refused = { ok: false, forbidden: true, error: expect.stringMatching(/^You can't grant permissions you don't hold: .*Manage workspaces/) };

    for (const scope of ["config:read", "deployments:write", "test-maps:write", "runs:read"]) {
      expect(await sa.createServiceAccount(form([["name", `Sneaky ${scope}`], ["ownerTeamId", ids.team], ["scope", scope]]))).toMatchObject({ ok: false, forbidden: true });
    }
    expect(await sa.createServiceAccount(form([["name", "Sneaky"], ["ownerTeamId", ids.team], ["scope", "deployments:write"]]))).toMatchObject(refused);
    expect(await system.select().from(s.serviceAccounts).where(eq(s.serviceAccounts.name, "Sneaky"))).toHaveLength(0);

    // Minting a token for an account amounts to granting its scopes; so does rotating one.
    expect(await sa.createServiceAccountToken(strong, form([["name", "Mine"], ["days", "90"], ["reach", "all"]]))).toMatchObject(refused);
    expect(await sa.rotateServiceAccountToken(strong, old.id)).toMatchObject(refused);
    expect(await system.select().from(s.serviceAccountTokens).where(eq(s.serviceAccountTokens.serviceAccountId, strong))).toHaveLength(1);

    // Nor can scopes be added to an account through Edit.
    const weak = await account([], "Weak");
    expect(await sa.updateServiceAccount(weak, form([["name", "Weak"], ["ownerTeamId", ids.team], ["scope", "runs:read"]]))).toMatchObject({ ok: false, forbidden: true });
    expect((await system.select().from(s.serviceAccounts).where(eq(s.serviceAccounts.id, weak)))[0]!.scopes).toEqual([]);

    // Taking access away stays possible: revoke and disable need only Manage members.
    expect(await sa.revokeServiceAccountToken(strong, old.id)).toMatchObject({ ok: true });
    expect(await sa.setServiceAccountEnabled(strong, false)).toMatchObject({ ok: true });
    // The refusals are on the audit log, like any refused grant.
    expect((await audits("access.denied")).length).toBeGreaterThan(0);
  });

  it("an admin holding every scope's permissions grants them all", async () => {
    await signInAs(ids.admin);
    const id = await account(["deployments:write", "test-maps:write", "runs:read", "config:read"], "Everything");
    expect((await token(id)).token).toMatch(/^gustwork_svc_/);
  });
});
