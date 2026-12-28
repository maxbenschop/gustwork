import { explicitOrganization, organizations, scopedDb, type Db } from "@gustwork/db";
import { migratedPglite, pglitePool, pgliteSystemDb } from "@gustwork/db/testing";

/**
 * PGlite with the real migrations and one organization, and a handle scoped like the worker's own
 * (`contextDb`): to the organization in scope (`withOrganization`), else the install's only one. What
 * reads or writes CURRENT_ORGANIZATION then works as it does in the worker. `system` sees past the scope.
 */
export async function scopedTestDb(): Promise<{ db: Db; system: Db; orgId: string; close(): Promise<void> }> {
  const pg = await migratedPglite();
  const system = pgliteSystemDb(pg);
  const [org] = await system.insert(organizations).values({ name: "Acme" }).returning();
  const orgId = org!.id;
  const db = scopedDb(pglitePool(pg, { role: null }), async () => explicitOrganization() ?? orgId);
  return { db, system, orgId, close: () => pg.close() };
}
