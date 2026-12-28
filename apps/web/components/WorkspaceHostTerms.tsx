import { runs, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { isUuid } from "@/lib/access";
import { codeHost, codeHostKind } from "@/lib/code-host";
import { db } from "@/lib/db";
import { HostTermsProvider } from "./HostTerms";

/**
 * Client components inside a workspace's pages speak for the workspace's code host (gustwork#212):
 * "merge request" for a GitLab workspace on an install whose default is GitHub. Only the host's
 * kind and address are read here; the page itself checks who may see the workspace.
 */
export async function WorkspaceHostTerms({ workspaceId, runId, children }: { workspaceId?: string; runId?: string; children: React.ReactNode }) {
  const [row] =
    workspaceId && isUuid(workspaceId)
      ? await db.select({ codeHost: workspaces.codeHost }).from(workspaces).where(eq(workspaces.id, workspaceId))
      : runId && isUuid(runId)
        ? await db.select({ codeHost: workspaces.codeHost }).from(runs).innerJoin(workspaces, eq(runs.workspaceId, workspaces.id)).where(eq(runs.id, runId))
        : [];
  // On the install's default host, the app's own provider already says it.
  if (!row?.codeHost || row.codeHost === (await codeHostKind())) return children;
  const host = await codeHost(row);
  return (
    <HostTermsProvider kind={host.kind} web={host.web}>
      {children}
    </HostTermsProvider>
  );
}
