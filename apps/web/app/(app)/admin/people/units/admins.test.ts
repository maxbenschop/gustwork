/**
 * Hand edits on a business unit whose admins follow identity provider groups (gustwork#219), against
 * a real Postgres (PGlite with Gustwork's migrations and row-level security).
 */
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", pg: null as unknown, actor: "" }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth", async () => {
  const { assertAllowed, resolveRole } = await import("@gustwork/core");
  const owner = async () => ({ id: state.actor, name: "Olu", organizationId: state.org, role: resolveRole("owner") });
  return { authorize: owner, authorizeAnywhere: owner, enforce: async (_a: unknown, d: Parameters<typeof assertAllowed>[0]) => assertAllowed(d), enforceIn: async () => {}, organization: async () => ({ id: state.org }) };
});
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org, requestOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { eq } = await import("drizzle-orm");
const { addUnitAdmin, removeUnitAdmin } = await import("./actions");

let system: ReturnType<typeof pgliteSystemDb>;
let ids: { unit: string; provider: string; ana: string; sam: string; kim: string };
const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};
const admins = async () => (await system.select().from(s.businessUnitAdmins).where(eq(s.businessUnitAdmins.unitId, ids.unit))).map((a) => a.userId).sort();

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
}, 120_000);

beforeEach(async () => {
  await system.delete(s.organizations);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  const o = org!.id;
  state.org = o;
  const [p] = await system.insert(s.identityProviders).values({ organizationId: o, name: "Okta", issuer: "https://acme.okta.com", clientId: "c", enabled: true }).returning();
  const [olu, ana, sam, kim] = await system
    .insert(s.users)
    .values(["Olu", "Ana", "Sam", "Kim"].map((name) => ({ organizationId: o, name, email: `${name.toLowerCase()}@acme.com`, role: name === "Olu" ? "owner" : "member" })))
    .returning();
  const [unit] = await system.insert(s.businessUnits).values({ organizationId: o, name: "Fintech" }).returning();
  state.actor = olu!.id;
  ids = { unit: unit!.id, provider: p!.id, ana: ana!.id, sam: sam!.id, kim: kim!.id };
  // Ana's flag came from an Okta group; Sam's was set by hand before the mapping.
  await system.insert(s.businessUnitAdmins).values([
    { organizationId: o, unitId: unit!.id, userId: ana!.id, managedBy: p!.id },
    { organizationId: o, unitId: unit!.id, userId: sam!.id },
  ]);
});

describe("a unit whose admins follow groups", { timeout: 30_000 }, () => {
  beforeEach(async () => {
    await system.insert(s.groupMappings).values({ organizationId: state.org, providerId: ids.provider, group: "fintech-admins", unitId: ids.unit });
  });

  it("refuses adding an admin by hand", async () => {
    const r = await addUnitAdmin(ids.unit, form({ userId: ids.kim }));
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain("managed by Okta");
    expect(await admins()).not.toContain(ids.kim);
  });

  it("refuses removing a flag the provider set, and allows removing one it didn't", async () => {
    expect(await removeUnitAdmin(ids.unit, ids.ana)).toMatchObject({ ok: false });
    expect(await admins()).toContain(ids.ana);
    expect(await removeUnitAdmin(ids.unit, ids.sam)).toMatchObject({ ok: true });
    expect(await admins()).not.toContain(ids.sam);
  });
});

describe("a unit without a mapping", { timeout: 30_000 }, () => {
  it("takes hand edits as before", async () => {
    expect(await addUnitAdmin(ids.unit, form({ userId: ids.kim }))).toMatchObject({ ok: true });
    expect(await removeUnitAdmin(ids.unit, ids.ana)).toMatchObject({ ok: true });
    expect(await admins()).toEqual([ids.sam, ids.kim].sort());
  });
});
