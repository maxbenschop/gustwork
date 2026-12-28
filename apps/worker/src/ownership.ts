import { SYSTEM_ACTOR, auditEvent, checkRepo, ruleWorkspaces, type CodeHostKind, type CodeRepo } from "@gustwork/core";
import { auditEvents, businessUnits, loadRepoRules, loadTeamAccess, ownershipRules, workspaces, type Db } from "@gustwork/db";
import { sql } from "drizzle-orm";

/*
 * Ownership rules (gustwork#218, docs/config-as-code.md "Ownership rules"). After each App sync
 * (the code search discovery pass, which lists every repository the GitHub App can read), a new
 * repository a rule matches gets a workspace on the rule's team, marked as managed by the rule,
 * with an audit event from the System. Repositories that already have a workspace, however it
 * was made, are left alone.
 */

export interface RuleSyncResult {
  created: { workspaceId: string; repo: string; rule: string }[];
  /** Repositories a rule matched but whose team may not use them (another business unit's). */
  skipped: { repo: string; rule: string; reason: string }[];
}

/**
 * Creates the workspaces the rules call for among `reachable`. `codeHost` is what new workspaces
 * store (null: the install's default host). Several workers may run this at once: an advisory lock
 * per organization and a fresh look at the workspaces inside it keep each repository to one workspace.
 */
export async function applyOwnershipRules(db: Db, reachable: readonly CodeRepo[], opts: { codeHost: CodeHostKind | null; enqueueBlueprintSync?: (workspaceId: string) => Promise<void> }): Promise<RuleSyncResult> {
  const result: RuleSyncResult = { created: [], skipped: [] };
  const rules = await db.select({ id: ownershipRules.id, name: ownershipRules.name, pattern: ownershipRules.pattern, teamId: ownershipRules.teamId }).from(ownershipRules);
  if (!rules.length || !reachable.length) return result;
  const [teamRows, repoRules, units] = await Promise.all([loadTeamAccess(db), loadRepoRules(db), db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits)]);
  const unitName = (id: string) => units.find((u) => u.id === id)?.name ?? "another";
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('gustwork-ownership:' || coalesce(gustwork_current_organization()::text, '')))`);
    const taken = await tx.select({ repo: workspaces.repo }).from(workspaces);
    for (const w of ruleWorkspaces(reachable, taken.map((t) => t.repo), rules)) {
      // A business unit's repository only goes to that unit's teams (gustwork#186), whatever the rule says.
      const usable = checkRepo(teamRows, [w.rule.teamId], w.repo, repoRules, unitName);
      if (!usable.allowed) {
        result.skipped.push({ repo: w.repo, rule: w.rule.name, reason: usable.reason });
        continue;
      }
      const [ws] = await tx
        .insert(workspaces)
        .values({ name: w.repo, repo: w.repo, codeHost: opts.codeHost, baseBranch: w.baseBranch, teamId: w.rule.teamId, managedByRule: w.rule.id })
        .returning({ id: workspaces.id, organizationId: workspaces.organizationId });
      await tx.insert(auditEvents).values(
        auditEvent(
          {
            action: "workspace.created",
            target: { type: "workspace", id: ws!.id, name: w.repo },
            data: { repo: w.repo, ...(opts.codeHost ? { codeHost: opts.codeHost } : {}), baseBranch: w.baseBranch, teamId: w.rule.teamId, rule: w.rule.name },
          },
          { organizationId: ws!.organizationId, actor: SYSTEM_ACTOR },
        ),
      );
      result.created.push({ workspaceId: ws!.id, repo: w.repo, rule: w.rule.name });
    }
  });
  for (const c of result.created) await opts.enqueueBlueprintSync?.(c.workspaceId);
  return result;
}
