import { checkRepo, DocsSourceError, reposLimited, typedDocSource, usableRepos, type codeSearchConfig, type TeamAccess } from "@gustwork/core";
import { businessUnits, docSources, loadRepoRules, loadTeamAccess, workspaces, type Db } from "@gustwork/db";
import { eq } from "drizzle-orm";

/*
 * Which repositories a run, or a workspace's docs sync, may reach when business units own
 * repositories (gustwork#186). The rule itself is `canUse` on the "repos" kind (@gustwork/core
 * access.ts); these apply it where the worker reads code or docs. Without owner rules or a
 * unit's Sharing list, every one of them allows everything, so installs without units behave as before.
 */

/**
 * Why a run may not start on `repo`, or null when it may: a team moved to another unit, or a
 * repository assigned to one after the workspace was created.
 */
export async function repoRefusal(db: Db, teams: readonly TeamAccess[], subject: readonly string[], repo: string): Promise<string | null> {
  const rules = await loadRepoRules(db);
  if (!reposLimited(teams, rules)) return null;
  const units = await db.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits);
  const d = checkRepo(teams, subject, repo, rules, (id) => units.find((u) => u.id === id)?.name ?? "another");
  return d.allowed ? null : `${d.reason} Ask an organization admin to change which business unit owns it or what the unit's Sharing includes.`;
}

/**
 * Why a run may not start in a workspace that pushes to `fork` (gustwork#213), or null when it
 * may. The run's grant lets it fetch the fork and push to it, so the fork follows the same rule
 * as the workspace's own repository. A fork can't be dropped as a submodule repository is: the
 * run would then push to the repository the workspace was told not to write to.
 */
export async function forkRefusal(db: Db, teams: readonly TeamAccess[], subject: readonly string[], fork: string | undefined): Promise<string | null> {
  if (!fork) return null;
  const refused = await repoRefusal(db, teams, subject, fork);
  return refused ? `This workspace pushes to the fork ${fork}. ${refused} Or change "Push to a fork" in the workspace's settings.` : null;
}

/**
 * A workspace's submodule repositories (gustwork#208) split into the ones a run may fetch and the
 * ones it may not. Each gets a read-only grant on the git gateway, which serves a granted repository
 * whether or not `.gitmodules` names it, so the list follows the same rule as the workspace's own
 * repository: one that another business unit owns, or that the organization doesn't share with the
 * unit, is dropped here even when it was saved before the rule existed or before the team moved.
 */
export async function splitSubmoduleRepos(db: Db, teams: readonly TeamAccess[], subject: readonly string[], repos: readonly string[]): Promise<{ allowed: string[]; dropped: string[] }> {
  if (!repos.length) return { allowed: [], dropped: [] };
  const rules = await loadRepoRules(db);
  const allowed = usableRepos(repos, teams, subject, rules) ?? [...repos];
  return { allowed, dropped: repos.filter((r) => !allowed.includes(r)) };
}

/**
 * The docs sources of a workspace a run may search: every Notion, Confluence and Drive source,
 * and the GitHub sources on repositories the run's teams may use. A source connected while its
 * repository belonged to the organization stops being searched once a unit owns it, and a
 * workspace without a team follows the starter's teams, as code search does. Null when nothing
 * limits repositories: search every source of the workspace.
 */
export async function docsSearchSources(db: Db, workspaceId: string, teams: readonly TeamAccess[], subject: readonly string[]): Promise<string[] | null> {
  const rules = await loadRepoRules(db);
  if (!reposLimited(teams, rules)) return null;
  const sources = (await db.select({ id: docSources.id, kind: docSources.kind, config: docSources.config }).from(docSources).where(eq(docSources.workspaceId, workspaceId))).map(typedDocSource);
  const repos = sources.flatMap((s) => (s.kind === "github" ? [s.config.repo] : []));
  const allowed = new Set((usableRepos(repos, teams, subject, rules) ?? repos).map((r) => r.toLowerCase()));
  return sources.filter((s) => s.kind !== "github" || allowed.has(s.config.repo.toLowerCase())).map((s) => s.id);
}

/**
 * For the docs sync: throws when a GitHub source's repository is out of its workspace team's reach,
 * so the sync stops pulling it and the Docs tab says why. A workspace without a team is checked
 * as one (organization repositories only); its runs filter again by the starter's teams.
 */
export async function assertDocsSourceReachable(db: Db, source: typeof docSources.$inferSelect): Promise<void> {
  const s = typedDocSource(source);
  if (s.kind !== "github") return;
  const [ws] = await db.select({ teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.id, source.workspaceId));
  const teams = await loadTeamAccess(db);
  const refusal = await repoRefusal(db, teams, ws?.teamId ? [ws.teamId] : [], s.config.repo);
  if (refusal) throw new DocsSourceError("permission", refusal);
}

/**
 * Whether code search goes to the registered server an admin chose (Admin → Code search) rather
 * than the built-in index. Only when it is usable for this run and nothing limits repositories:
 * a registered server can't be told which repositories a run may read.
 */
type CodeSearchConfig = ReturnType<typeof codeSearchConfig>;
export function useExternalCodeSearch(config: CodeSearchConfig, serverUsable: boolean, repos: readonly string[] | null): config is Extract<CodeSearchConfig, { backend: "mcp" }> {
  return config.backend === "mcp" && serverUsable && repos === null;
}
