import { createDb, organizations, type Db } from "@gustwork/db";
import { migratedPglite, pgliteSystemDb } from "@gustwork/db/testing";
import { sql } from "drizzle-orm";

/**
 * A real Postgres with Gustwork's schema, from its migrations, and one organization (rows written
 * without one belong to it, as on a self-hosted install). By default PGlite, in process, so CI
 * needs no database server; it connects as the superuser, so row-level security does not apply.
 * PGlite runs one query at a time; set WORKER_TEST_DATABASE_URL to an empty, migrated throwaway
 * database to run the same tests on a real server with a connection pool, where races are real.
 */
export async function testDb(): Promise<Db & { reset(): Promise<void> }> {
  const url = process.env.WORKER_TEST_DATABASE_URL;
  const db = url ? createDb(url) : pgliteSystemDb(await migratedPglite());
  const [org] = await db.select({ id: organizations.id }).from(organizations).limit(1);
  if (!org) await db.insert(organizations).values({ name: "Acme" });
  return Object.assign(db, {
    reset: async () => {
      await db.execute(sql`truncate workspaces cascade`);
    },
  });
}

/** Empties every organization's rows. The audit log refuses truncation (migration 0002_audit_guards); replica mode skips its trigger. */
export async function truncateOrganizations(db: Db) {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
}

/** `db`, whose statements fail like node-postgres's while `postgres.away` is set. For a whole run with real connections, see ./outage.test.ts. */
export function goesAway<T extends Db>(db: T, postgres: { away: boolean }): T {
  const statements = new Set<PropertyKey>(["select", "insert", "update", "delete", "execute", "transaction"]);
  return new Proxy(db, {
    get(target, key) {
      if (postgres.away && statements.has(key)) throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
