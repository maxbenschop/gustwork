import "server-only";
import { randomBytes } from "node:crypto";
import { effectiveBranchPattern, newRunBranch, RUN_BRANCH_PREFIX } from "@gustwork/core";
import { organizations, runs, workspaces } from "@gustwork/db";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";

type Workspace = Pick<typeof workspaces.$inferSelect, "id" | "organizationId" | "branchPattern" | "baseBranch">;

async function organizationPattern(organizationId: string): Promise<string | null> {
  const [org] = await db.select({ branchPattern: organizations.branchPattern }).from(organizations).where(eq(organizations.id, organizationId));
  return org?.branchPattern ?? null;
}

/** The organization's branch pattern as it applies, with `{random}` added and its prefix: what a workspace without its own uses. */
export async function organizationBranchPattern(organizationId: string): Promise<{ pattern: string; prefix: string; stored: string | null }> {
  const stored = await organizationPattern(organizationId);
  return { ...effectiveBranchPattern({ organization: stored }), stored };
}

/**
 * A new run's branch, from the workspace's branch pattern (or the organization's),
 * and the prefix to store on the run as `branchPrefix`: the git gateway lets the
 * run push only under it (#183).
 */
export async function runBranch(ws: Workspace, title: string, o: { issue?: string | null; fallback?: string } = {}): Promise<{ branch: string; branchPrefix: string }> {
  const { branch, prefix } = newRunBranch(
    { organization: await organizationPattern(ws.organizationId), workspace: ws.branchPattern, baseBranch: ws.baseBranch },
    { title, issue: o.issue, random: randomBytes(3).toString("hex"), fallback: o.fallback },
  );
  return { branch, branchPrefix: prefix };
}

/**
 * Whether `headRef` is an agent's branch in any of `connected` (workspaces on one repository).
 *
 * Under `gustwork/` it always is: nobody else uses that prefix, and runs from before
 * migration 0034 have no stored prefix. Under a custom prefix it is only when one of
 * their runs made that branch (or its parent, for a stack's `/pr-N`): prefixes such as
 * `feature/` are shared with people and other bots, so a prefix match alone would count
 * their pull requests as the agent's (#183). A run's row exists before its pull request does.
 */
export async function isAgentBranch(connected: readonly Pick<Workspace, "id">[], headRef: string): Promise<boolean> {
  if (connected.length === 0) return false;
  if (headRef.startsWith(RUN_BRANCH_PREFIX) && headRef.length > RUN_BRANCH_PREFIX.length) return true;
  const [known] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inArray(
          runs.workspaceId,
          connected.map((w) => w.id),
        ),
        isNotNull(runs.branchPrefix),
        sql`(${runs.branch} = ${headRef} or starts_with(${headRef}, ${runs.branch} || '/'))`,
      ),
    )
    .limit(1);
  return Boolean(known);
}
