import { notFound } from "next/navigation";
import { WorkspaceHostTerms } from "@/components/WorkspaceHostTerms";
import { workspaceForPage } from "@/lib/access";
import { denial } from "@/lib/auth";

/**
 * Every page of a workspace speaks for its code host (gustwork#212). A workspace that doesn't
 * exist is a 404 here, above every skeleton: once a loading.tsx has streamed, the status is 200
 * whatever the page decides (HALL-143). Someone who may not see workspaces gets the page's own
 * "no access" instead.
 */
export default async function WorkspaceLayout({ children, params }: { children: React.ReactNode; params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  if (!(await denial("view_workspaces")) && !(await workspaceForPage(workspaceId))) notFound();
  return <WorkspaceHostTerms workspaceId={workspaceId}>{children}</WorkspaceHostTerms>;
}
