/**
 * CLI tokens expire, carry scopes, and end with "Sign out everywhere" (HALL-105, gustwork#188),
 * against a real Postgres: PGlite with Gustwork's migrations and row-level security, connected as
 * the web app is. Requests go through the real `api()` wrapper and routes.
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
const security = await import("@/app/(app)/admin/security/actions");
const cli = await import("@/app/cli/actions");
const me = await import("@/app/api/v1/me/route");
const sessions = await import("@/app/api/v1/sessions/route");
const config = await import("@/app/api/v1/admin/config/route");
const tokenRoute = await import("@/app/api/cli/token/route");

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const DAY = 86_400_000;
let system: ReturnType<typeof pgliteSystemDb>;
let ids: { owner: string; member: string };
let n = 0;

/** A token for `userId`, saved the way approval saves one (or, with `expiresAt: null` and no scopes, the way older releases did). */
async function token(userId: string, opts: { scopes?: string[] | null; expiresAt?: Date | null } = {}) {
  const t = `gustwork_${String(++n).padEnd(43, "t")}`;
  const [row] = await system
    .insert(s.apiTokens)
    .values({ organizationId: state.org, userId, name: `laptop ${n}`, tokenHash: hash(t), scopes: opts.scopes === undefined ? ["read", "write"] : opts.scopes, expiresAt: opts.expiresAt === undefined ? new Date(Date.now() + 90 * DAY) : opts.expiresAt })
    .returning();
  return { token: t, id: row!.id };
}

const call = async (route: (req: Request, ctx: unknown) => Promise<Response>, t: string, method = "GET", path = "/api/v1/me", body?: unknown) => {
  const res = await route(new Request(`https://acme.gustwork.test${path}`, { method, headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), {});
  return { status: res.status, body: (await res.json()) as { error?: string; message?: string } & Record<string, unknown> };
};
const signInAs = async (userId: string) => {
  state.sessionToken = `session-${userId}-${"x".repeat(20)}`;
  await system.insert(s.authSessions).values({ organizationId: state.org, userId, tokenHash: hash(state.sessionToken), expiresAt: new Date(Date.now() + DAY) });
};
const audits = async (action: string) => system.select().from(s.auditEvents).where(eq(s.auditEvents.action, action));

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
  const [member] = await system.insert(s.users).values({ organizationId: org!.id, name: "Kim", email: "kim@acme.com", role: "admin" }).returning();
  ids = { owner: owner!.id, member: member!.id };
  await signInAs(owner!.id);
});

describe("CLI tokens", { timeout: 30_000 }, () => {
  it("Sign out everywhere revokes the person's CLI tokens and their approved logins: the token then gets 401", async () => {
    const t = await token(ids.member);
    expect((await call(me.GET as never, t.token)).status).toBe(200);
    await system.insert(s.deviceCodes).values({ organizationId: state.org, deviceCodeHash: hash("waiting"), userCode: "BCDF-GHJK", status: "approved", userId: ids.member, expiresAt: new Date(Date.now() + 600_000) });

    expect(await people.signOutEverywhere(ids.member)).toMatchObject({ ok: true });

    expect(await call(me.GET as never, t.token)).toMatchObject({ status: 401, body: { error: "unauthorized" } });
    expect(await system.select().from(s.deviceCodes).where(eq(s.deviceCodes.userId, ids.member))).toEqual([]);
    const [event] = await audits("sign_in.signed_out_everywhere");
    expect(event!.data).toMatchObject({ sessions: 0, cliLogins: 2 });
  });

  it("refuses an expired token with a sentence saying so", async () => {
    const t = await token(ids.member, { expiresAt: new Date(Date.now() - 1000) });
    expect(await call(me.GET as never, t.token)).toMatchObject({ status: 401, body: { error: "token_expired", message: "Your CLI sign-in expired. Run gustwork login." } });
  });

  it("keeps an older token without an expiry working until the owner's cut-off", async () => {
    const t = await token(ids.member, { scopes: null, expiresAt: null });
    expect((await call(me.GET as never, t.token)).status).toBe(200);
    // Older tokens may do everything their person's role allows, admin routes included.
    expect((await call(config.GET as never, t.token, "GET", "/api/v1/admin/config")).status).toBe(200);

    const fd = new FormData();
    fd.set("date", new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10));
    expect(await security.setLegacyTokensUntil(fd)).toMatchObject({ ok: true });
    expect((await call(me.GET as never, t.token)).status).toBe(200);

    fd.set("date", "2020-01-01");
    expect(await security.setLegacyTokensUntil(fd)).toMatchObject({ ok: true });
    expect(await call(me.GET as never, t.token)).toMatchObject({ status: 401, body: { error: "token_expired" } });
    // A token with its own expiry is not affected by the cut-off.
    expect((await call(me.GET as never, (await token(ids.member)).token)).status).toBe(200);
  });

  it("refuses a request outside the token's scopes, whatever the person's role", async () => {
    const read = await token(ids.member, { scopes: ["read"] });
    expect((await call(me.GET as never, read.token)).status).toBe(200);
    expect(await call(sessions.POST as never, read.token, "POST", "/api/v1/sessions", {})).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });

    const write = await token(ids.member, { scopes: ["read", "write"] });
    expect(await call(config.GET as never, write.token, "GET", "/api/v1/admin/config")).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });
    expect(await call(config.PUT as never, write.token, "PUT", "/api/v1/admin/config", { config: {} })).toMatchObject({ status: 403, body: { error: "insufficient_scope" } });

    const admin = await token(ids.member, { scopes: ["read", "write", "admin"] });
    expect((await call(config.GET as never, admin.token, "GET", "/api/v1/admin/config")).status).toBe(200);
  });

  it("lets an admin sign out one of someone else's tokens, audited", async () => {
    const t = await token(ids.member);
    const other = await token(ids.member);
    expect(await people.revokeMemberApiToken(ids.member, t.id)).toMatchObject({ ok: true });
    expect((await call(me.GET as never, t.token)).status).toBe(401);
    expect((await call(me.GET as never, other.token)).status).toBe(200);
    const [event] = await audits("cli.token_revoked");
    expect(event).toMatchObject({ actorId: ids.owner, targetId: t.id, data: { personId: ids.member } });
    // Someone else's token id under this person changes nothing.
    const owners = await token(ids.owner);
    await people.revokeMemberApiToken(ids.member, owners.id);
    expect((await call(me.GET as never, owners.token)).status).toBe(200);
  });

  it("issues a token with the access and expiry chosen at approval", async () => {
    await system.insert(s.deviceCodes).values({ organizationId: state.org, deviceCodeHash: hash("device-1"), userCode: "BCDF-GHJK", expiresAt: new Date(Date.now() + 600_000) });
    const fd = new FormData();
    fd.set("access", "read");
    fd.set("days", "7");
    expect(await cli.approveDevice("BCDF-GHJK", fd)).toMatchObject({ ok: true });
    const res = await tokenRoute.POST(new Request("https://acme.gustwork.test/api/cli/token", { method: "POST", body: JSON.stringify({ device_code: "device-1" }) }), {} as never);
    const body = (await res.json()) as { token: string; expires_at: string; scopes: string[] };
    expect(body.scopes).toEqual(["read"]);
    expect(Math.round((new Date(body.expires_at).getTime() - Date.now()) / DAY)).toBe(7);
    const [row] = await system.select().from(s.apiTokens).where(eq(s.apiTokens.tokenHash, hash(body.token)));
    expect(row).toMatchObject({ scopes: ["read"], userId: ids.owner });
    expect(await call(sessions.POST as never, body.token, "POST", "/api/v1/sessions", {})).toMatchObject({ status: 403 });
  });
});
