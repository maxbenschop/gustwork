import { runs } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { WorkspaceHostTerms } from "@/components/WorkspaceHostTerms";
import { isUuid, workspaceForPage } from "@/lib/access";
import { denial } from "@/lib/auth";
import { db } from "@/lib/db";

/**
 * A run page speaks for its workspace's code host (gustwork#212). A missing run is a 404, decided
 * here before the run's skeleton streams (HALL-143); the page shows "no access" itself.
 */
export default async function RunLayout({ children, params }: { children: React.ReactNode; params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  if (!(await denial("view_workspaces"))) {
    const [run] = isUuid(runId) ? await db.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, runId)) : [];
    if (!run || !(await workspaceForPage(run.workspaceId))) notFound();
  }
  return <WorkspaceHostTerms runId={runId}>{children}</WorkspaceHostTerms>;
}
