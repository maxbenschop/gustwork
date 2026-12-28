import { teamMembers, teams } from "@gustwork/db";
import { eq } from "drizzle-orm";
import type { AuthDb } from "./db";

/**
 * Every organization starts with one team, named after it, led by its owner (gustwork#315).
 * A workspace without a team is visible to admins only, so without this an owner who follows
 * Admin → Setup invites a teammate who can't open the first workspace or approve its plans.
 * Setup's workspace step and the invite dialog pick this team while it is the only one.
 *
 * Does nothing when the organization already has teams (an install from before sign-in).
 * `tx` must be scoped to the organization already.
 */
export async function createFirstTeam(tx: AuthDb, organizationId: string, name: string, ownerId: string): Promise<void> {
  const [existing] = await tx.select({ id: teams.id }).from(teams).where(eq(teams.organizationId, organizationId)).limit(1);
  if (existing) return;
  const [team] = await tx.insert(teams).values({ organizationId, name }).returning({ id: teams.id });
  await tx.insert(teamMembers).values({ organizationId, teamId: team!.id, userId: ownerId, lead: true });
}
