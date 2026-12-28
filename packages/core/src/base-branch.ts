import { RepoUnreachable, type Forge } from "./ports";

/**
 * The base branch of a workspace or of one hand-off (gustwork#207): what agents branch from and
 * open their changes against. Checked on the code host when it is saved, so a typo is a field
 * error then and not a failed clone later.
 */

/** Why `name` can't be a branch name (git's own rules, `git check-ref-format`), or undefined when it can. */
export function branchNameProblem(name: string): string | undefined {
  const ok =
    name.length > 0 &&
    name.length <= 244 &&
    // No spaces, control characters or the characters git gives a meaning to.
    !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(name) &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !name.includes("//") &&
    !/^[-/]/.test(name) &&
    !/[/.]$/.test(name) &&
    name !== "@" &&
    !name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"));
  return ok ? undefined : "Enter a branch name, like main or release/2.4.";
}

/** `unknown`: the host couldn't say (not connected, down, too slow, or it can't read the repository). */
export type BranchCheck = "exists" | "missing" | "unknown";

/**
 * A host's "not found": the adapters' errors carry the HTTP `status`, and a 404 they can't tell from
 * a repository they can't reach is a `RepoUnreachable` (GitHub answers a missing branch that way).
 */
const notFound = (err: unknown): boolean => err instanceof RepoUnreachable || (typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404);

/**
 * Whether `branch` exists in `repo`. A "not found" from `branchHead` alone doesn't say: hosts answer a missing
 * branch, a missing repository and a token without access alike. So the default branch is asked
 * for next: when that can be read, the repository is there and the branch is not.
 * Any other failure (a 5xx, a rate limit, a dropped connection) says nothing about the branch: `unknown`.
 */
export async function checkBranch(forge: Pick<Forge, "branchHead" | "defaultBranch"> | null | undefined, repo: string, branch: string, timeoutMs = 8_000): Promise<BranchCheck> {
  if (!forge?.branchHead || !forge.defaultBranch) return "unknown";
  const { branchHead, defaultBranch } = forge;
  const check = (async (): Promise<BranchCheck> => {
    try {
      await branchHead.call(forge, { repo, branch });
      return "exists";
    } catch (err) {
      if (!notFound(err)) return "unknown";
      try {
        // The default branch itself always exists: a host that names it but has no head for it is an empty repository.
        return (await defaultBranch.call(forge, { repo })) === branch ? "unknown" : "missing";
      } catch {
        return "unknown";
      }
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<BranchCheck>((resolve) => {
    timer = setTimeout(() => resolve("unknown"), timeoutMs);
  });
  try {
    return await Promise.race([check, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/** The sentence a pull request and a run say when a hand-off chose another base than its workspace's; undefined when it didn't. */
export function baseBranchNote(base: string, workspaceBase: string | undefined): string | undefined {
  return workspaceBase && base !== workspaceBase ? `Targets \`${base}\`, not the workspace's base branch \`${workspaceBase}\`.` : undefined;
}
