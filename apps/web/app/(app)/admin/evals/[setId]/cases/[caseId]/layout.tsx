import { can } from "@gustwork/core";
import { evalCases, workspaces } from "@gustwork/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";

/** A missing case, or one with no diff yet, is a 404 before the skeleton streams (HALL-143). */
export default async function EvalCaseLayout({ children, params }: { children: React.ReactNode; params: Promise<{ setId: string; caseId: string }> }) {
  if (!can(await currentUser(), "view_workspaces")) return children;
  const { setId, caseId } = await params;
  const [row] =
    isUuid(setId) && isUuid(caseId)
      ? await db
          .select({ id: evalCases.id })
          .from(evalCases)
          .innerJoin(workspaces, eq(workspaces.id, evalCases.workspaceId))
          .where(and(eq(evalCases.id, caseId), eq(evalCases.evalSetId, setId), isNotNull(evalCases.diff)))
      : [];
  if (!row) notFound();
  return children;
}
