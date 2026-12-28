import { can } from "@gustwork/core";
import { evalRuns } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";

/** A missing eval run is a 404 before the skeleton streams (HALL-143); the page shows "no access" itself. */
export default async function EvalRunLayout({ children, params }: { children: React.ReactNode; params: Promise<{ runId: string }> }) {
  if (!can(await currentUser(), "view_workspaces")) return children;
  const { runId } = await params;
  const [run] = isUuid(runId) ? await db.select({ id: evalRuns.id }).from(evalRuns).where(eq(evalRuns.id, runId)) : [];
  if (!run) notFound();
  return children;
}
