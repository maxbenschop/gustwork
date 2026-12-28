import { sessions } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { isUuid, workspaceForPage } from "@/lib/access";
import { denial } from "@/lib/auth";
import { db } from "@/lib/db";

/** A missing session is a 404, decided before the session's skeleton streams (HALL-143). The page shows "no access" itself. */
export default async function SessionLayout({ children, params }: { children: React.ReactNode; params: Promise<{ workspaceId: string; sessionId: string }> }) {
  if (await denial("view_workspaces")) return children;
  const { workspaceId, sessionId } = await params;
  const found = await workspaceForPage(workspaceId);
  if (!found || found.denied) return children;
  const [session] = isUuid(sessionId) ? await db.select({ workspaceId: sessions.workspaceId }).from(sessions).where(eq(sessions.id, sessionId)) : [];
  // A run of a change across repositories is in another workspace than its session (gustwork#213).
  if (session && session.workspaceId !== found.ws.id) redirect(`/w/${session.workspaceId}/s/${sessionId}`);
  if (!session) notFound();
  return children;
}
