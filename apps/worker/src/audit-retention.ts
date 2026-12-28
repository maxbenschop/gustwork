import { SYSTEM_ACTOR, auditEvent } from "@gustwork/core";
import { auditEvents, organizations, type Db } from "@gustwork/db";
import { and, eq, lt, sql } from "drizzle-orm";

/**
 * Deletes audit events older than the retention period and records, as the
 * System, how many it deleted (docs/audit-log.md). Several workers may run
 * this at once; an advisory lock lets only one of them do it.
 */
export async function purgeExpiredAuditEvents(db: Db, retentionDays: number, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  return db.transaction(async (tx) => {
    const res = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext('gustwork-audit-retention')) as locked`);
    if (!res.rows[0]?.locked) return 0;
    let total = 0;
    for (const org of await tx.select({ id: organizations.id }).from(organizations)) {
      const deleted = await tx
        .delete(auditEvents)
        .where(and(eq(auditEvents.organizationId, org.id), lt(auditEvents.createdAt, cutoff)))
        .returning({ id: auditEvents.id });
      if (!deleted.length) continue;
      total += deleted.length;
      await tx
        .insert(auditEvents)
        .values(
          auditEvent(
            { action: "audit.purged", data: { count: deleted.length, retentionDays, before: cutoff.toISOString() } },
            { organizationId: org.id, actor: SYSTEM_ACTOR },
          ),
        );
    }
    return total;
  });
}
