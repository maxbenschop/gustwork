import "server-only";
import { branchNameProblem, checkBranch, type CodeHostKind } from "@gustwork/core";

/** Which code host to ask: a workspace (its own host), a kind, or nothing for the install's default (gustwork#212). */
type Host = CodeHostKind | { codeHost: string | null } | null | undefined;
import { hostTerms } from "./code-host";
import { hostForge } from "./forge";
import { UserError } from "./result";

/**
 * Refuses a base branch that can't be one, or that the code host says the repository doesn't have
 * (gustwork#207). When the host can't say (not connected, down, no access to the repository) the
 * branch is accepted: the run's clone reports that, as before.
 */
export async function assertBaseBranch(repo: string, branch: string, field = "baseBranch", host?: Host): Promise<void> {
  const problem = branchNameProblem(branch);
  if (problem) throw new UserError(problem, field);
  const forge = await hostForge(host).catch(() => null);
  if ((await checkBranch(forge, repo, branch)) === "missing") throw new UserError(`This branch doesn't exist on ${(await hostTerms(host)).name}.`, field);
}

/** Branch names to suggest for `repo`, the ones starting with what was typed first. Empty when the host can't be asked. */
export async function suggestBranches(repo: string, query: string, host?: Host): Promise<string[]> {
  const forge = await hostForge(host).catch(() => null);
  if (!forge?.branches) return [];
  const typed = query.trim().slice(0, 200);
  try {
    return await forge.branches({ repo, query: typed, limit: 30 });
  } catch {
    return [];
  }
}

/** The repository's default branch on the host, or null when the host can't say. */
export async function hostDefaultBranch(repo: string, host?: Host): Promise<string | null> {
  const forge = await hostForge(host).catch(() => null);
  if (!forge?.defaultBranch) return null;
  try {
    return await forge.defaultBranch({ repo });
  } catch {
    return null;
  }
}
