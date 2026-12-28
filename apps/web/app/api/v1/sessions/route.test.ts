/**
 * Which `mode` POST /api/v1/sessions accepts (gustwork#343), through the real `api()` wrapper
 * against a real Postgres (PGlite).
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {}, has: () => false }),
  headers: async () => new Headers({ host: "acme.gustwork.test" }),
}));
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {} }));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});
vi.mock("@gustwork/db", async (orig) => {
  const real = await orig<typeof import("@gustwork/db")>();
  const { pglitePool } = await import("@gustwork/db/testing");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = () => pglitePool(state.pg as PGlite);
  return {
    ...real,
    resolverDb: () => drizzle(pool() as never, { schema: real.schema }),
    resolve: (kind: Parameters<typeof real.resolve>[0], key: string) => real.resolve(kind, key, pool()),
  };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { createHash } = await import("node:crypto");
const { POST } = await import("./route");

const TOKEN = `gustwork_${"t".repeat(43)}`;
let system: ReturnType<typeof pgliteSystemDb>;

const start = async (extra: Record<string, unknown>) => {
  const res = await POST(
    new Request("https://acme.gustwork.test/api/v1/sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ workspace: "acme/payments-api", request: "Add retries", ...extra }),
    }),
    {},
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

beforeAll(async () => {
  state.pg = await migratedPglite();
  system = pgliteSystemDb(state.pg as PGlite);
}, 120_000);

beforeEach(async () => {
  vi.stubEnv("GITHUB_TOKEN", "t");
  await system.delete(s.organizations);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
  const organizationId = org!.id;
  const [owner] = await system.insert(s.users).values({ organizationId, name: "Olu", email: "olu@acme.com", role: "owner" }).returning();
  await system.insert(s.apiTokens).values({ organizationId, userId: owner!.id, name: "script", tokenHash: createHash("sha256").update(TOKEN).digest("hex"), scopes: ["read", "write"], expiresAt: new Date(Date.now() + 86_400_000) });
  await system.insert(s.workspaces).values({ organizationId, name: "Payments", repo: "acme/payments-api" });
  await system.insert(s.providers).values({ organizationId, name: "Provider", protocol: "anthropic", baseUrl: "https://models.test", models: ["m"] });
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/v1/sessions", { timeout: 30_000 }, () => {
  it.each(["ask", "implement", "reserach", "Plan", "", null, 1, ["plan"]])("refuses mode %j and starts nothing", async (mode) => {
    expect(await start({ mode })).toEqual({ status: 400, body: { error: "invalid", message: "The mode must be one of: plan, research. Leave it out to start with a plan." } });
    expect(await system.select().from(s.sessions)).toEqual([]);
    expect(await system.select().from(s.runs)).toEqual([]);
  });

  it.each([
    [{}, "plan"],
    [{ mode: "plan" }, "plan"],
    [{ mode: "research" }, "research"],
  ])("with %j starts a %s run", async (extra, blueprint) => {
    expect(await start(extra)).toMatchObject({ status: 201, body: { run: { status: "queued", blueprint } } });
    expect(await system.select().from(s.runs)).toMatchObject([{ blueprint }]);
  });
});
