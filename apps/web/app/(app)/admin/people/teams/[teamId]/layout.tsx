import { teams } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { isUuid } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { ownership } from "@/lib/units";

/** A missing team, or another business unit's that the person isn't in, is a 404 before the skeleton streams (HALL-143). */
export default async function TeamLayout({ children, params }: { children: React.ReactNode; params: Promise<{ teamId: string }> }) {
  const [{ teamId }, me, own] = await Promise.all([params, currentUser(), ownership("manage_members")]);
  const [team] = isUuid(teamId) ? await db.select({ id: teams.id, unitId: teams.unitId }).from(teams).where(and(eq(teams.id, teamId), eq(teams.organizationId, me.organizationId))) : [];
  if (!team || !(own.sees(team.unitId) || me.teams.includes(team.id))) notFound();
  return children;
}
