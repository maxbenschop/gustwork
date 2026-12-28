/**
 * Which code this server runs (AGPL-3.0, docs/hosted.md section 6). Release images are built with
 * GUSTWORK_COMMIT (the git commit) and GUSTWORK_VERSION_BUILT (the release); GUSTWORK_SOURCE_URL is the public repository.
 */
export const DEFAULT_SOURCE_URL = "https://github.com/maxbenschop/gustwork";

export interface RunningSource {
  commit: string | null;
  version: string | null;
  repository: string;
  /** The tree of the running commit, or the repository when the commit isn't known. */
  url: string;
}

export function runningSource(env: Record<string, string | undefined> = process.env): RunningSource {
  const commit = /^[0-9a-f]{7,40}$/i.test(env.GUSTWORK_COMMIT?.trim() ?? "") ? env.GUSTWORK_COMMIT!.trim().toLowerCase() : null;
  const version = env.GUSTWORK_VERSION_BUILT?.trim() || null;
  let repository = DEFAULT_SOURCE_URL;
  try {
    const u = new URL(env.GUSTWORK_SOURCE_URL?.trim() || DEFAULT_SOURCE_URL);
    if (u.protocol === "https:") repository = u.href.replace(/\/+$/, "");
  } catch {
    // Not a URL: keep the default.
  }
  return { commit, version, repository, url: commit ? `${repository}/tree/${commit}` : repository };
}
