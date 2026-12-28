import "server-only";
import { users } from "@gustwork/db";
import { and, eq, sql } from "drizzle-orm";
import type { db } from "./db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The organization's active owners, with nobody else able to add or take one away until this
 * transaction ends. Everything that can leave the organization without an owner takes this first: a
 * role change, a removal, a transfer of ownership and a deactivation over SCIM. A check made before
 * the transaction isn't enough: two owners who demote each other at the same moment both count two
 * (gustwork#414). Under READ COMMITTED the read below sees what the one before it committed.
 *
 * The lock keeps the name it had when only SCIM took it, so it also holds against a web process of
 * the previous release during an upgrade.
 */
export async function lockOwners(tx: Tx, organizationId: string): Promise<string[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-scim-owner:${organizationId}`}))`);
  const rows = await tx.select({ id: users.id }).from(users).where(and(eq(users.organizationId, organizationId), eq(users.role, "owner"), eq(users.status, "active")));
  return rows.map((r) => r.id);
}
