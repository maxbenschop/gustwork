/**
 * A real database and a real signed-in person for admin server action tests: PGlite with Gustwork's
 * migrations and row-level security, the web app's own `lib/auth` (permission checks, refusals
 * recorded as `access.denied`) and `lib/audit`, behind a session cookie made with `createSession`.
 *
 * vi.mock is hoisted per file, so each test file mocks the Next.js modules and `@/lib/db` itself,
 * with the modules built here:
 *
 *   vi.mock("server-only", () => ({}));
 *   vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
 *   vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
 *   vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
 *   vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
 */
import type { PGlite } from "@electric-sql/pglite";
import { createSession, SESSION_COOKIE } from "@gustwork/auth";
import { contextDb, explicitOrganization, schema as s, type Db } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";

export const harness = {
  /** The organization the request is for. */
  org: "",
  pg: null as PGlite | null,
  /** The session cookie sent with the request; none means signed out. */
  token: undefined as string | undefined,
};

let systemDb: Db | null = null;
/** A superuser handle: sees every organization, for seeding and for checking what an action wrote. */
export const system = () => systemDb!;

/** Each test file starts one database (migrations take a few seconds) and resets it per test. */
export async function startDb() {
  harness.pg = await migratedPglite();
  systemDb = pgliteSystemDb(harness.pg);
}

/** `@/lib/db`: the request's handle, scoped to `harness.org` like the app's. */
export function requestDb() {
  const pool = { connect: () => pglitePool(harness.pg!).connect() };
  const requestOrganizationId = async () => harness.org;
  const currentOrganizationId = async () => explicitOrganization() ?? harness.org;
  return { db: contextDb(requestOrganizationId, pool), currentOrganizationId, requestOrganizationId };
}

/** `next/headers`: no headers, and only the session cookie. */
export function nextHeaders() {
  return {
    headers: async () => new Headers(),
    cookies: async () => ({
      get: (name: string) => (name === SESSION_COOKIE && harness.token ? { name, value: harness.token } : undefined),
      set: () => {},
      delete: () => {},
    }),
  };
}

/** `next/navigation`: redirects and not-found throw, as in Next.js, and `attempt` lets them through. */
export function nextNavigation() {
  const signal = (digest: string) => Object.assign(new Error(digest), { digest });
  return {
    redirect: (to: string): never => {
      throw signal(`NEXT_REDIRECT ${to}`);
    },
    notFound: (): never => {
      throw signal("NEXT_NOT_FOUND");
    },
    unstable_rethrow: (e: unknown) => {
      if (e && typeof e === "object" && "digest" in e) throw e;
    },
  };
}

export type Role = "owner" | "admin" | "member" | "viewer";

/** A set-up organization with one active person per built-in role. */
export async function seedOrg(name = "Acme") {
  const [org] = await system().insert(s.organizations).values({ name, setupCompletedAt: new Date() }).returning();
  const people = await system()
    .insert(s.users)
    .values((["owner", "admin", "member", "viewer"] as const).map((role) => ({ organizationId: org!.id, name: `${name} ${role}`, email: `${role}@${name.toLowerCase()}.test`, role })))
    .returning();
  const by = (role: Role) => people.find((p) => p.role === role)!;
  return { org: org!, owner: by("owner"), admin: by("admin"), member: by("member"), viewer: by("viewer") };
}

/** Empties the database and seeds Acme (the request's organization) and Globex (another one). */
export async function resetDb() {
  await system().delete(s.organizations);
  const acme = await seedOrg("Acme");
  const globex = await seedOrg("Globex");
  harness.org = acme.org.id;
  harness.token = undefined;
  return { acme, globex };
}

/** Signs this person in: the next action runs as them. */
export async function signInAs(user: { id: string; organizationId: string }) {
  const pool = { connect: () => pglitePool(harness.pg!).connect() };
  harness.token = (await createSession(contextDb(() => user.organizationId, pool), user.id)).token;
}

/** The audit events of the request's organization with this action, oldest first. */
export async function auditRows(action: string, organizationId = harness.org) {
  const rows = await system().select().from(s.auditEvents).where(and(eq(s.auditEvents.organizationId, organizationId), eq(s.auditEvents.action, action)));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/** The one audit event with this action, checked to name `actor` as a person. */
export async function audited(action: string, actor: { id: string; name: string }) {
  const rows = await auditRows(action);
  expect(rows, `one ${action} event`).toHaveLength(1);
  const row = rows[0]!;
  expect({ actorId: row.actorId, actorName: row.actorName, actorKind: row.actorKind, source: row.source }).toEqual({ actorId: actor.id, actorName: actor.name, actorKind: "person", source: "web" });
  return row;
}

/** No event of this kind was written. */
export async function notAudited(action: string) {
  expect(await auditRows(action), `no ${action} event`).toEqual([]);
}

/** An ActionResult refused by a permission check, with the refusal recorded for `permission`. */
export async function expectForbidden(result: unknown, permission?: string) {
  expect(result).toMatchObject({ ok: false, forbidden: true });
  if (permission) expect((await auditRows("access.denied")).map((r) => r.data.permission)).toContain(permission);
}

export const form = (fields: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) fd.append(k, one);
  return fd;
};

export { s };
