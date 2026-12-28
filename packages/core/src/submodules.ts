import { GIT_IDLE_LIMIT, pathProblem, type CloneOptions } from "./checkout";
import { isRepoPath, REPO_PATH, repoPathHint, type CodeHostKind } from "./code-host";
import type { Origin } from "./ports";

/**
 * Submodules and Git LFS in a sandbox's clone (gustwork#208).
 *
 * Submodules: a workspace lists the repositories its runs may also fetch. The git gateway serves
 * them read-only (`readOnly` on its grant), and after the clone each submodule whose repository
 * is the workspace's own or on that list is checked out at depth 1. One in any other repository
 * stays empty, and the run's log says which and why.
 *
 * Git LFS: needs no setting. A sandbox's LFS endpoint is its git remote, so the gateway answers
 * it. After the clone, a repository that tracks files with LFS gets `git lfs install --local`
 * and the contents of the LFS files that are checked out.
 */

export const MAX_SUBMODULE_REPOS = 20;

/**
 * A workspace's submodule repositories from what a person typed (one per line or comma), named
 * the way the code host names repositories. Without duplicates, sorted. Throws the first problem.
 */
export function parseSubmoduleRepos(input: string | readonly string[], kind: CodeHostKind): string[] {
  const raw = (typeof input === "string" ? input.split(/[\n,]/) : [...input]).map((r) => r.trim().replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "")).filter(Boolean);
  for (const repo of raw) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(repo) || /^[^/\s]+@[^/\s]+:/.test(repo)) throw new Error(`Enter "${repo}" as the repository's name, not its address: ${repoPathHint(kind)}`);
    if (!isRepoPath(kind, repo)) throw new Error(`"${repo}" is not a repository: enter it as ${repoPathHint(kind)}`);
  }
  const seen = new Set<string>();
  const repos = raw.filter((r) => !seen.has(r.toLowerCase()) && seen.add(r.toLowerCase())).sort((a, b) => a.localeCompare(b));
  if (repos.length > MAX_SUBMODULE_REPOS) throw new Error(`A workspace lists at most ${MAX_SUBMODULE_REPOS} submodule repositories`);
  return repos;
}

/** Repositories that were stored: anything that is not a plain repository path is dropped rather than put in a URL. */
export const safeSubmoduleRepos = (repos: readonly string[] | null | undefined): string[] => (repos ?? []).filter((r) => REPO_PATH.test(r)).slice(0, MAX_SUBMODULE_REPOS);

/**
 * The address prefixes of a code host that `.gitmodules` may use for a repository on it, each
 * rewritten to the gateway with `url.<gateway>.insteadOf`: https, and the two ways of writing ssh.
 * Only for hosts where the rest of the address is the repository's name, as the gateway takes it:
 * GitHub, GitLab and Bitbucket Cloud. Elsewhere (Azure DevOps' `_git`, Bitbucket Data Center's
 * `scm`) only a relative submodule address (`../other.git`) resolves.
 */
export function submoduleHostPrefixes(kind: CodeHostKind, web: string): string[] {
  if (kind !== "github" && kind !== "gitlab" && kind !== "bitbucket") return [];
  let url: URL;
  try {
    url = new URL(web);
  } catch {
    return [];
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}/`;
  return [base, `git@${url.hostname}:`, `ssh://git@${url.hostname}/`];
}

export interface Submodule {
  name: string;
  path: string;
  url: string;
}

/** `git config -z -f .gitmodules --get-regexp '^submodule\..*\.(path|url)$'`: each entry is `key\nvalue\0`. */
export function parseGitmodules(output: string): Submodule[] {
  const byName = new Map<string, Partial<Submodule>>();
  for (const entry of output.split("\0")) {
    const at = entry.indexOf("\n");
    if (at < 0) continue;
    const m = /^submodule\.(.+)\.(path|url)$/i.exec(entry.slice(0, at));
    if (!m) continue;
    const sub = byName.get(m[1]!) ?? {};
    sub[m[2]!.toLowerCase() as "path" | "url"] = entry.slice(at + 1);
    byName.set(m[1]!, sub);
  }
  return [...byName].flatMap(([name, s]) => (s.path && s.url ? [{ name, path: s.path, url: s.url }] : []));
}

const stripGit = (path: string) => path.replace(/\/+$/, "").replace(/\.git$/i, "");

/**
 * The address every repository of the origin's host hangs under: the origin without its own
 * repository, `http://git.gustwork.internal/` for `http://git.gustwork.internal/acme/api.git`.
 */
export function originRoot(origin: Pick<Origin, "url">, repo: string): string {
  const url = stripGit(origin.url);
  if (repo && url.toLowerCase().endsWith(`/${repo.toLowerCase()}`)) return url.slice(0, url.length - repo.length);
  return `${new URL(origin.url).origin}/`;
}

/**
 * The repository on the gateway that a submodule address names, or undefined when it is on
 * another host. `repo` is the origin's own repository. Relative addresses resolve against the
 * origin, as git resolves them.
 */
export function submoduleRepo(url: string, origin: Pick<Origin, "url" | "insteadOf">, repo: string): string | undefined {
  const root = originRoot(origin, repo);
  let address = url;
  if (url.startsWith("./") || url.startsWith("../")) {
    // Climbing above the host's root is no repository; URL resolution would quietly stop at the root.
    const depth = `${stripGit(origin.url).slice(root.length)}/${url}`.split("/").reduce((d, part) => (d < 0 || part === "" || part === "." ? d : part === ".." ? d - 1 : d + 1), 0);
    if (depth < 0) return undefined;
    address = new URL(url, `${origin.url.replace(/\/+$/, "")}/`).href;
  }
  const prefix = [root, ...(origin.insteadOf ?? [])].find((p) => address.toLowerCase().startsWith(p.toLowerCase()));
  if (prefix === undefined) return undefined;
  let rest: string;
  try {
    rest = decodeURIComponent(address.slice(prefix.length));
  } catch {
    return undefined;
  }
  const named = stripGit(rest.replace(/^\/+/, ""));
  return REPO_PATH.test(named) ? named : undefined;
}

/** Where a submodule address points, for a log line: the host, never a credential in the address. */
function addressHost(url: string): string {
  const scp = /^[^/\s@]+@([^/\s:]+):/.exec(url);
  if (scp) return scp[1]!;
  try {
    return new URL(url).host || "another host";
  } catch {
    return "another host";
  }
}

export interface SubmodulePlan {
  /** Checked out: their repository is the workspace's own or on its list. */
  fetch: (Submodule & { repo: string })[];
  /** Left empty, each with the sentence for the run's log. */
  refused: (Submodule & { reason: string })[];
}

/** Which of the clone's submodules the run may check out. `repo` is the workspace's own repository. */
export function planSubmodules(submodules: readonly Submodule[], repo: string, origin: Pick<Origin, "url" | "insteadOf">, allowed: readonly string[]): SubmodulePlan {
  const ok = new Set([repo, ...allowed].map((r) => r.toLowerCase()));
  const plan: SubmodulePlan = { fetch: [], refused: [] };
  for (const sub of submodules) {
    if (pathProblem(sub.path) !== null) {
      plan.refused.push({ ...sub, reason: "its path is not a plain directory in the repository" });
      continue;
    }
    const target = submoduleRepo(sub.url, origin, repo);
    if (!target) plan.refused.push({ ...sub, reason: `it is on ${addressHost(sub.url)}, and runs fetch only from this workspace's code host` });
    else if (!ok.has(target.toLowerCase())) plan.refused.push({ ...sub, reason: `${target} is not on this workspace's list of submodule repositories (workspace settings → Checkout)` });
    else plan.fetch.push({ ...sub, repo: target });
  }
  return plan;
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const SUBMODULE_DONE = "gustwork:submodule-ok ";
export const SUBMODULE_FAILED = "gustwork:submodule-failed ";
export const SUBMODULE_WHY = "gustwork:why ";

/** Lists the clone's submodules for `parseGitmodules`. Prints nothing in a repository without `.gitmodules`. */
export const LIST_SUBMODULES = `{ [ ! -f .gitmodules ] || git config -z -f .gitmodules --get-regexp '^submodule\\..*\\.(path|url)$'; } 2>/dev/null || true`;

/**
 * A shell script, run in the clone, that checks out `plan.fetch` at depth 1 through the gateway.
 * A submodule's clone does not read the superproject's config, so the proxy lease and the
 * address rewrite are passed to it with `-c`, and then written into its own config for the
 * fetches an agent makes later. A submodule outside a workspace's directories has no directory
 * in a sparse checkout and is skipped. Prints one marker line per submodule; never fails as a whole.
 */
export function submoduleScript(plan: SubmodulePlan, origin: Origin, repo: string): string {
  const root = originRoot(origin, repo);
  const rewrite = `url.${root}.insteadOf`;
  const prefixes = origin.insteadOf ?? [];
  const config = Object.entries({ ...GIT_IDLE_LIMIT, ...origin.gitConfig });
  const flags = [...config.map(([k, v]) => `-c ${sh(`${k}=${v}`)}`), ...prefixes.map((p) => `-c ${sh(`${rewrite}=${p}`)}`)].join(" ");
  const persist = (dir: string) =>
    [
      ...config.map(([k, v]) => `git -C ${dir} config ${sh(k)} ${sh(v)}`),
      `{ git -C ${dir} config --unset-all ${sh(rewrite)} || true; }`,
      ...prefixes.map((p) => `git -C ${dir} config --add ${sh(rewrite)} ${sh(p)}`),
    ].join(" && ");
  // git's own last words about a submodule that failed follow its marker, each line behind SUBMODULE_WHY.
  const each = plan.fetch.map(
    (s) =>
      `if [ -d ${sh(s.path)} ]; then ` +
      `if err="$({ git ${flags} submodule update -q --init --depth 1 -- ${sh(s.path)} && ${persist(sh(s.path))}; } 2>&1 >/dev/null)"; then echo ${sh(`${SUBMODULE_DONE}${s.path}`)}; ` +
      `else echo ${sh(`${SUBMODULE_FAILED}${s.path}`)}; printf '%s\\n' "$err" | tail -n 3 | sed ${sh(`s/^/${SUBMODULE_WHY}/`)}; fi; fi`,
  );
  // In the superproject too: `git submodule update` on another branch, or `git ls-remote <the host's address>`, then go through the gateway.
  return [persist("."), ...each].join("\n");
}

/** Removes the run's git credential from every checked-out submodule, before a snapshot is taken. */
export function stripSubmoduleConfigScript(origin: Origin): string {
  const keys = Object.keys(origin.gitConfig ?? {});
  if (!keys.length) return "true";
  return `[ ! -f .gitmodules ] || git submodule foreach --quiet ${sh(keys.map((k) => `{ git config --unset-all ${sh(k)} || [ $? -eq 5 ]; }`).join(" && "))}`;
}

export const LFS_NONE = "gustwork:lfs-none";
export const LFS_MISSING = "gustwork:lfs-missing";
export const LFS_NO_HOOK = "gustwork:lfs-no-hook";
export const LFS_POINTERS = "gustwork:lfs-pointers ";
export const LFS_PULLED = "gustwork:lfs-pulled";
export const LFS_READY = "gustwork:lfs-ready";
export const LFS_FAILED = "gustwork:lfs-failed";

/**
 * A shell script, run in the clone, that sets Git LFS up when the repository tracks files with it.
 *
 * `git lfs install --local` writes the filters and the pre-push hook into the clone, so a commit
 * stores a pointer and a push uploads the content. When no filter was configured while the clone
 * checked files out (an image whose git-lfs was never `install`ed), the files on disk are pointer
 * text. It then prints LFS_POINTERS and how many, for LFS_PULL_SCRIPT.
 */
export const LFS_SCRIPT =
  `if [ -z "$(git ls-files ':(attr:filter=lfs)' 2>/dev/null | head -n 1)" ]; then echo ${LFS_NONE}; ` +
  `elif ! command -v git-lfs >/dev/null 2>&1; then echo ${LFS_MISSING}; ` +
  `else had="$(git config --get filter.lfs.process || git config --get filter.lfs.smudge || true)"; ` +
  `git lfs install --local >/dev/null 2>&1 || { git lfs install --local --skip-repo >/dev/null && echo ${LFS_NO_HOOK}; } || { echo ${LFS_FAILED}; exit 1; }; ` +
  `if [ -z "$had" ]; then echo "${LFS_POINTERS}$(git ls-files -t ':(attr:filter=lfs)' | grep -vc '^S ')"; fi; echo ${LFS_READY}; fi`;

/**
 * Turns the pointer text LFS_SCRIPT found into the files' contents: they are removed and checked out
 * again, which runs them through the filter and downloads their contents in one batch. That takes the
 * files from the index entries that are checked out, where `git lfs pull` would also write the ones
 * outside a workspace's directories. A failed download puts the pointers back, prints LFS_FAILED and
 * fails the script with git's words.
 */
export const LFS_PULL_SCRIPT =
  `git ls-files -z -t ':(attr:filter=lfs)' | xargs -0 sh -c 'for e; do case "$e" in "S "*) ;; *) rm -f -- "\${e#? }";; esac; done' _ && ` +
  `{ git checkout -q -- . || { GIT_LFS_SKIP_SMUDGE=1 git checkout -q -- . ; echo ${LFS_FAILED}; exit 1; }; } && echo ${LFS_PULLED}`;

type Exec = (cmd: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/**
 * After the clone, in the clone: checks out the submodules the workspace allows and sets up Git
 * LFS. `exec` runs a command in the clone; `log` gets one sentence per thing a person should know,
 * among them what is being downloaded before it is: that may take hours. So `exec` sets no time limit
 * (gustwork#456). A download that stands still ends by itself: git's after GIT_IDLE_LIMIT, git-lfs's
 * after its `lfs.activitytimeout` of 30 seconds.
 * Throws only when LFS files could not be downloaded: the tree would be pointer text.
 */
export async function finishCheckout(exec: Exec, repo: string, origin: Origin, clone: CloneOptions, log: (message: string) => void | Promise<void>): Promise<void> {
  const listed = parseGitmodules((await exec(LIST_SUBMODULES)).stdout);
  if (listed.length) {
    const plan = planSubmodules(listed, repo, origin, safeSubmoduleRepos(clone.submodules));
    for (const s of plan.refused) await log(`Submodule ${s.path} was not checked out: ${s.reason}. Its directory is empty.`);
    if (plan.fetch.length) {
      const named = (subs: SubmodulePlan["fetch"]) => `${subs.length === 1 ? "submodule" : "submodules"} ${subs.map((s) => `${s.path} (${s.repo})`).join(", ")}`;
      // One outside a workspace's directories has no directory here, and is skipped.
      const here = (await exec(plan.fetch.map((s) => `[ ! -d ${sh(s.path)} ] || printf '%s\\n' ${sh(s.path)}`).join("\n"))).stdout.split("\n");
      const wanted = plan.fetch.filter((s) => here.includes(s.path));
      if (wanted.length) await log(`Downloading ${named(wanted)}`);
      const r = await exec(submoduleScript(plan, origin, repo));
      const lines = r.stdout.split("\n");
      const done = plan.fetch.filter((s) => lines.includes(`${SUBMODULE_DONE}${s.path}`));
      if (done.length) await log(`Checked out ${named(done)} through the git gateway, read-only`);
      for (const s of plan.fetch) {
        const at = lines.indexOf(`${SUBMODULE_FAILED}${s.path}`);
        if (at < 0) continue;
        const said: string[] = [];
        for (let i = at + 1; i < lines.length && lines[i]!.startsWith(SUBMODULE_WHY); i++) said.push(lines[i]!.slice(SUBMODULE_WHY.length).trim());
        const why = said.filter(Boolean).join(" ").slice(-400);
        await log(`Submodule ${s.path} could not be fetched from ${s.repo}, so its directory is empty${why ? `: ${why}.` : "."} Check that Gustwork's code host connection can read ${s.repo}.`);
      }
    }
  }

  let lfs = await exec(LFS_SCRIPT);
  let out = lfs.stdout.split("\n");
  const pointers = Number(out.find((line) => line.startsWith(LFS_POINTERS))?.slice(LFS_POINTERS.length) ?? 0);
  if (pointers) {
    await log(`Git LFS: downloading the contents of ${pointers} ${pointers === 1 ? "file" : "files"}`);
    lfs = await exec(LFS_PULL_SCRIPT);
    out = [...out, ...lfs.stdout.split("\n")];
  }
  if (out.includes(LFS_MISSING)) {
    await log("This repository keeps files in Git LFS, but the sandbox image has no git-lfs: those files are pointer text here, and new ones would be committed whole. Add git-lfs to the environment's image.");
    return;
  }
  if (out.includes(LFS_FAILED)) throw new Error(`Git LFS files could not be downloaded through the git gateway: ${(lfs.stderr || lfs.stdout).trim().slice(-1500)}`);
  if (!out.includes(LFS_READY)) return;
  if (out.includes(LFS_NO_HOOK)) await log("Git LFS: the repository has a pre-push hook of its own, so Gustwork did not install git-lfs's. New LFS files are uploaded only if that hook runs `git lfs pre-push`.");
  await log(out.includes(LFS_PULLED) ? "Git LFS: downloaded the contents of the checked-out LFS files through the git gateway" : "Git LFS is set up: LFS files have their contents");
}
