import "server-only";
import { managedByRuleNote } from "@gustwork/core";
import { ownershipRules } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { UserError } from "./result";

/*
 * Ownership rules (gustwork#218, docs/config-as-code.md "Ownership rules"). Rules are configuration:
 * the web app only reads them, to keep people from undoing by hand what a rule decides.
 */

/** The names of the rules that give `teamId` repositories. */
export async function teamOwnershipRules(teamId: string): Promise<string[]> {
  return (await db.select({ name: ownershipRules.name }).from(ownershipRules).where(eq(ownershipRules.teamId, teamId))).map((r) => r.name).sort();
}

/** Refuses to move or delete a workspace an ownership rule made: the rule decides its team, and would make it again. */
export async function assertNotManagedByRule(ws: { managedByRule?: string | null }, field?: string): Promise<void> {
  if (!ws.managedByRule) return;
  const [rule] = await db.select({ name: ownershipRules.name }).from(ownershipRules).where(eq(ownershipRules.id, ws.managedByRule));
  if (rule) throw new UserError(managedByRuleNote(rule.name), field);
}
