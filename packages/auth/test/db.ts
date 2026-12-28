import { migratedPglite, pgliteSystemDb } from "@gustwork/db/testing";
import { createDb } from "@gustwork/db";
import { sql } from "drizzle-orm";
import type { AuthDb } from "../src/db";

/**
 * A real Postgres with Gustwork's schema, from its migrations. By default PGlite, in process, so CI
 * needs no database server; it connects as the superuser, so row-level security does not apply.
 * Set AUTH_TEST_DATABASE_URL to an empty throwaway database (already migrated) to run the same
 * tests on a real server with a connection pool, where races are real.
 */
export async function testDb(): Promise<AuthDb & { reset(): Promise<void> }> {
  const url = process.env.AUTH_TEST_DATABASE_URL;
  const db = (url ? createDb(url) : pgliteSystemDb(await migratedPglite())) as unknown as AuthDb;
  return Object.assign(db, {
    reset: async () => {
      // The audit log refuses truncation (migration 0002_audit_guards); replica mode skips its trigger.
      await db.execute(sql`set session_replication_role = replica`);
      await db.execute(sql`truncate organizations, setup_codes, signup_requests, retired_slugs cascade`);
      await db.execute(sql`set session_replication_role = origin`);
    },
  });
}
