import { ForbiddenError } from "@gustwork/core";
import { exportOrganization, isHosted } from "@gustwork/db";
import { audit } from "@/lib/audit";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";

/**
 * GET /admin/organization/export (hosted, owner only): the organization's plans, sessions and audit
 * log as one JSON file (HALL-54). The export is audited before it is built, so it shows in the file.
 */
export async function GET() {
  if (!isHosted()) return new Response("Not found", { status: 404 });
  let actor;
  try {
    actor = await authorize("manage_organization");
  } catch (e) {
    if (e instanceof ForbiddenError) return new Response(e.message, { status: 403 });
    throw e;
  }
  const org = await organization();
  await audit(actor, { action: "organization.exported", target: { type: "organization", id: org.id, name: org.name } });
  const data = await exportOrganization(db, actor.organizationId);
  const stamp = data.exportedAt.slice(0, 10);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="gustwork-${org.slug ?? "organization"}-${stamp}.json"`,
      "cache-control": "no-store",
    },
  });
}
