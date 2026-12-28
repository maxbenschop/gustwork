import { can } from "@gustwork/core";
import { evalSets } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";

/** A missing eval set is a 404 before the skeleton streams (HALL-143); the pages show "no access" themselves. */
export default async function EvalSetLayout({ children, params }: { children: React.ReactNode; params: Promise<{ setId: string }> }) {
  if (!can(await currentUser(), "view_workspaces")) return children;
  const { setId } = await params;
  const [set] = isUuid(setId) ? await db.select({ id: evalSets.id }).from(evalSets).where(eq(evalSets.id, setId)) : [];
  if (!set) notFound();
  return children;
}
