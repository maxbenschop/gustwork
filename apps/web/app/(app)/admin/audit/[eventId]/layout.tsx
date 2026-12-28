import { auditEvents } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { auditScopeFor, auditScopeWhere } from "@/lib/audit-query";
import { db } from "@/lib/db";

/** An event that doesn't exist, or is outside the person's units, is a 404 before the skeleton streams (HALL-143). */
export default async function AuditEventLayout({ children, params }: { children: React.ReactNode; params: Promise<{ eventId: string }> }) {
  const me = await currentUser();
  const scope = await auditScopeFor(me);
  if (!scope) return children;
  const { eventId } = await params;
  const [row] = isUuid(eventId)
    ? await db.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.id, eventId), eq(auditEvents.organizationId, me.organizationId), auditScopeWhere(scope)))
    : [];
  if (!row) notFound();
  return children;
}
