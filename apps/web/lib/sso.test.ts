/**
 * The first single sign-on of an account someone else may have opened with its invitation link
 * (gustwork#364): it ends everything that could sign in or act as the person from before. Against a
 * real Postgres (PGlite with Gustwork's migrations and row-level security).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());

const { auditRows, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { eq } = await import("drizzle-orm");
const { completeSsoSignIn } = await import("./sso");
const { authenticateRequest, createApiToken } = await import("./tokens");

type Seed = Awaited<ReturnType<typeof resetDb>>["acme"];
let acme: Seed;
let nina: typeof s.users.$inferSelect;

const provider = async (name: string) => (await system().insert(s.identityProviders).values({ organizationId: acme.org.id, name, issuer: `https://${name.toLowerCase()}.example`, clientId: "c", enabled: true }).returning())[0]!;
const signIn = (p: typeof s.identityProviders.$inferSelect, subject = "nina-1") => completeSsoSignIn(p as never, acme.org, { subject, email: "nina@acme.test", emailVerified: true, name: "Nina", raw: {} } as never);

/** What whoever opened the invitation could have set up while signed in as Nina. Returns the CLI token. */
async function foothold() {
  const organizationId = acme.org.id;
  await signInAs(nina);
  await system().insert(s.passkeys).values({ organizationId, userId: nina.id, credentialId: `key-${Math.random()}`, publicKey: "x", name: "Laptop" });
  await system().update(s.users).set({ githubUserId: 666, githubLogin: "nina" }).where(eq(s.users.id, nina.id));
  await system().insert(s.deviceCodes).values({ organizationId, deviceCodeHash: `c-${Math.random()}`, userCode: `u-${Math.random()}`, status: "approved", userId: nina.id, expiresAt: new Date(Date.now() + 600_000) });
  const [ws] = await system().insert(s.workspaces).values({ organizationId, name: "Shop", repo: "acme/shop" }).returning();
  const [run] = await system().insert(s.runs).values({ organizationId, workspaceId: ws!.id, blueprint: "implement", model: "claude-sonnet", harness: "claude-code", status: "taken_over", createdBy: nina.id }).returning();
  await system().insert(s.sandboxSessions).values({ organizationId, runId: run!.id, userId: nina.id, userName: "Nina", via: "ssh", tokenHash: `t-${Math.random()}`, expiresAt: new Date(Date.now() + 600_000) });
  return (await createApiToken(nina.id, "his laptop", { scopes: ["read"] })).token;
}

const left = async () => ({
  sessions: (await system().select().from(s.authSessions).where(eq(s.authSessions.userId, nina.id))).map((x) => x.method),
  passkeys: (await system().select().from(s.passkeys).where(eq(s.passkeys.userId, nina.id))).length,
  github: (await system().select().from(s.users).where(eq(s.users.id, nina.id)))[0]!.githubUserId,
  cli: (await system().select().from(s.apiTokens).where(eq(s.apiTokens.userId, nina.id))).filter((t) => !t.revokedAt).length + (await system().select().from(s.deviceCodes).where(eq(s.deviceCodes.userId, nina.id))).length,
  sandbox: (await system().select().from(s.sandboxSessions).where(eq(s.sandboxSessions.userId, nina.id))).filter((t) => !t.revokedAt).length,
});
/** Who a request with this CLI token acts as. */
const whoIs = async (token: string) => {
  const auth = await authenticateRequest(new Request("https://gustwork.acme.test/api/v1/runs", { headers: { authorization: `Bearer ${token}` } }));
  return "actor" in auth ? auth.actor.email : auth.refused;
};

beforeAll(startDb, 120_000);
beforeEach(async () => {
  ({ acme } = await resetDb());
  nina = (await system().insert(s.users).values({ organizationId: acme.org.id, name: "Nina", email: "nina@acme.test", role: "member" }).returning())[0]!;
});

describe("the first single sign-on of an account", { timeout: 30_000 }, () => {
  it("ends the sessions, passkeys, GitHub link, CLI sign-ins and sandbox access from before it, and says so in the audit log", async () => {
    const token = await foothold();
    expect(await whoIs(token)).toBe("nina@acme.test");

    expect(await signIn(await provider("Okta"))).toEqual({ ok: true });

    // Only the session this sign-in started is left.
    expect(await left()).toEqual({ sessions: ["oidc"], passkeys: 0, github: null, cli: 0, sandbox: 0 });
    expect(await whoIs(token)).toBe("unauthorized");
    const rows = await auditRows("sign_in.earlier_access_ended");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: nina.id, targetId: nina.id, targetName: "Nina", data: { provider: "Okta", sessions: 1, passkeys: 1, githubAccounts: 1, cliLogins: 2, sandboxAccess: 1 } });
  });

  it("records nothing when there was nothing to end", async () => {
    expect(await signIn(await provider("Okta"))).toEqual({ ok: true });
    expect(await auditRows("sign_in.earlier_access_ended")).toEqual([]);
  });

  it("leaves what the person set up later alone, at the next sign-in and when the organization moves to another provider", async () => {
    const okta = await provider("Okta");
    await signIn(okta);
    const token = await foothold();
    await signIn(okta);
    expect(await left()).toMatchObject({ passkeys: 1, github: 666, cli: 2, sandbox: 1 });

    // Okta is replaced: its identities go with it.
    await system().delete(s.identityProviders).where(eq(s.identityProviders.id, okta.id));
    await signIn(await provider("Entra"), "nina-entra");
    expect(await left()).toMatchObject({ sessions: ["oidc"], passkeys: 1, github: 666, cli: 2, sandbox: 1 });
    expect(await whoIs(token)).toBe("nina@acme.test");
  });
});
