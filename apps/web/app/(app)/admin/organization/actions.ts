"use server";

import { DeletionHeldError, endSupportGrant, isHosted, isUuid, requestDeletion } from "@gustwork/db";
import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { authorize, organization } from "@/lib/auth";
import { db } from "@/lib/db";
import { attempt, UserError } from "@/lib/result";

/**
 * Hosted only (HALL-54, docs/hosted.md section 6): an owner deletes the organization or ends Gustwork
 * support's access early. Both are audited by the functions in @gustwork/db, in the same transaction.
 */

const PAGE = "/admin/organization";

/** Asks for deletion. Confirmed by typing the organization's address (its slug). */
export async function deleteOrganization(fd: FormData) {
  if (!isHosted()) notFound();
  const r = await attempt(async () => {
    const actor = await authorize("manage_organization");
    const org = await organization();
    const typed = String(fd.get("confirm") ?? "").trim();
    if (typed !== (org.slug ?? org.name)) throw new UserError(`Type ${org.slug ?? org.name} to confirm.`, "confirm");
    const done = await requestDeletion(db, actor.organizationId, { id: actor.id, name: actor.name, kind: "person" }).catch((e: unknown) => {
      if (e instanceof DeletionHeldError) throw new UserError(e.message);
      throw e;
    });
    if (!done) throw new UserError("Deletion was already asked for.");
  });
  if (!r.ok) return r;
  // The organization is closed from now on; the next request shows why.
  redirect("/");
}

/** Ends a support grant before it expires. */
export async function endSupportAccess(grantId: string) {
  if (!isHosted()) notFound();
  return attempt(async () => {
    const actor = await authorize("manage_organization");
    if (!isUuid(grantId)) throw new UserError("That support access isn't open.");
    const ended = await endSupportGrant(db, grantId, { id: actor.id, name: actor.name, kind: "person" }, actor.organizationId);
    if (!ended) throw new UserError("That support access isn't open any more.");
    revalidatePath(PAGE);
  });
}
