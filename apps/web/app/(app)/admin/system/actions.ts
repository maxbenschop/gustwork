"use server";

import { isHosted } from "@gustwork/db";
import { redirect } from "next/navigation";
import { authorize } from "@/lib/auth";
import { enqueueDoctor } from "@/lib/queue";
import { attempt } from "@/lib/result";

/*
 * Admin → System. The web app only asks: a worker runs the `gustwork doctor` checks (it can reach
 * Docker and the egress proxy) and writes the report this page shows.
 */

/** Asks a worker to run the checks again; the page then waits for a report newer than `asked` (see enqueueDoctor for a press that joins a job already queued). */
export async function runSystemChecks() {
  return attempt(async () => {
    await authorize("view_system");
    // Hosted: the operator console runs the install's checks, not an organization (HALL-54).
    if (isHosted()) throw new Error("System checks are not available here.");
    const since = await enqueueDoctor();
    redirect(`/admin/system?asked=${since}`);
  });
}
