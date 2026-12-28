import { runCaps, type RunCaps } from "@gustwork/core";
import { CURRENT_ORGANIZATION, organizations, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/**
 * The budget of one run's or eval's key on the model gateway (gustwork#197): the install's caps from
 * the environment, and under its dollar cap the one the organization chose in Admin → Usage. Read
 * for each run, so a new cap applies to the next run that starts. A run's own token budget wins
 * over the install's token cap.
 */
export async function runBudget(db: Db, install: RunCaps, organizationId: string | undefined, run?: { tokenBudget: number | null }): Promise<RunCaps> {
  const [org] = await db
    .select({ runBudgetUsd: organizations.runBudgetUsd })
    .from(organizations)
    .where(organizationId ? eq(organizations.id, organizationId) : eq(organizations.id, CURRENT_ORGANIZATION))
    .limit(1);
  const caps = runCaps(install, org?.runBudgetUsd);
  return { tokens: run?.tokenBudget ?? caps.tokens, usd: caps.usd };
}
