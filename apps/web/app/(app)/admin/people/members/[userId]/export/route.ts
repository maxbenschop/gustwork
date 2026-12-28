import { check } from "@gustwork/core";
import { exportPersonalData, users } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/audit";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";

/**
 * GET /admin/people/members/:id/export: everything Gustwork keeps about one person, as JSON, for a
 * data access request (HALL-68, docs/data.md). Needs "Manage members and roles", like the People
 * export. Audited before it is built, so the file includes its own event.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params;
  const me = await currentUser();
  const d = check(me, "manage_members");
  if (!d.allowed) return new Response(d.reason, { status: 403 });
  const [person] = await db.select({ id: users.id, name: users.name }).from(users).where(and(eq(users.id, userId), eq(users.organizationId, me.organizationId)));
  if (!person) return new Response("Not found", { status: 404 });
  await audit(me, { action: "person.data_exported", target: { type: "person", id: person.id, name: person.name } });
  const data = await exportPersonalData(db, me.organizationId, person.id);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="gustwork-personal-data-${person.id}-${data.exportedAt.slice(0, 10)}.json"`,
      "cache-control": "no-store",
    },
  });
}
