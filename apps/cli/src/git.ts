import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * "owner/name" from a git remote URL: git@github.com:acme/api.git, https://github.com/acme/api,
 * ssh://git@ghe.acme.com:22/acme/api.git. Azure DevOps' remotes give "organization/project/repository":
 * https://acme@dev.azure.com/acme/Payments/_git/api, git@ssh.dev.azure.com:v3/acme/Payments/api.
 * Null when it isn't one.
 */
export function repoFromRemote(remote: string): string | null {
  const url = remote.trim();
  const azure =
    /^(?:https?):\/\/(?:[^@/]+@)?[^/]+\/(?:.+\/)?([\w.-]+)\/([\w.%-]+)\/_git\/([\w.%-]+?)\/?$/.exec(url) ?? // https, on dev.azure.com or a server
    /^[\w.-]+@[\w.-]+:v3\/([\w.-]+)\/([\w.%-]+)\/([\w.%-]+?)\/?$/.exec(url); // ssh
  if (azure) return azure.slice(1, 4).map(decodeURIComponent).join("/");
  const m =
    /^[\w.-]+@[\w.-]+:(?:\d+\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url) ?? // scp-like
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?[^/]+\/(?:.+\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The repository of the current directory's `origin` remote, if any. */
export async function currentRepo(cwd = process.cwd()): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)("git", ["remote", "get-url", "origin"], { cwd, timeout: 5000 });
    return repoFromRemote(stdout);
  } catch {
    return null;
  }
}

/** The commit the current directory has checked out, if it is a git repository. */
export async function headCommit(cwd = process.cwd()): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd, timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
