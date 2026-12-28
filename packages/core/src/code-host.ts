/**
 * What differs between code hosts that is not behind the `Forge` port: the words
 * people use, where things live on the web, and how repositories are named.
 * Pure data and string building, so the web app, the worker and the engine agree.
 *
 * An install has a default code host and may connect more (docs/code-hosts.md, gustwork#212): each
 * workspace names its host, and one without a name is on the default. Bitbucket is two kinds:
 * `bitbucket` is Bitbucket Cloud (bitbucket.org, API 2.0) and `bitbucket-dc` is Bitbucket
 * Data Center (self-managed, REST 1.0). People call both "Bitbucket", but their addresses,
 * refs, APIs and webhooks differ.
 */

export const CODE_HOST_KINDS = ["github", "gitlab", "azure-devops", "bitbucket", "bitbucket-dc"] as const;
export type CodeHostKind = (typeof CODE_HOST_KINDS)[number];

export const isCodeHostKind = (v: unknown): v is CodeHostKind => typeof v === "string" && (CODE_HOST_KINDS as readonly string[]).includes(v);

/** The words a host's own interface uses, so Gustwork's match what people see there. */
export interface CodeHostTerms {
  /** "GitHub", "GitLab", "Azure DevOps", "Bitbucket" */
  name: string;
  /** "pull request" or "merge request" */
  change: string;
  /** "pull requests" or "merge requests" */
  changes: string;
  /** "Pull request" or "Merge request" */
  Change: string;
  /** "Pull requests" or "Merge requests" */
  Changes: string;
  /** "PR" or "MR" */
  abbr: string;
  /** "PRs" or "MRs" */
  abbrs: string;
  /** What marks a number as a change: "#" on GitHub, "!" on GitLab and Azure DevOps. */
  sigil: string;
  /** What CI is called: "checks", "pipelines" or "builds". */
  ci: string;
  /** What one run of the CI that `ci` names is called, as in "no workflow ran": "workflow", "pipeline" or "build". */
  ciRun: string;
  /** What Gustwork reaches the host with, for messages: "GitHub App", "GitLab token", "Azure DevOps identity", "Bitbucket token". */
  credential: string;
}

const TERMS: Record<CodeHostKind, CodeHostTerms> = {
  github: { name: "GitHub", change: "pull request", changes: "pull requests", Change: "Pull request", Changes: "Pull requests", abbr: "PR", abbrs: "PRs", sigil: "#", ci: "checks", ciRun: "workflow", credential: "GitHub App" },
  gitlab: { name: "GitLab", change: "merge request", changes: "merge requests", Change: "Merge request", Changes: "Merge requests", abbr: "MR", abbrs: "MRs", sigil: "!", ci: "pipelines", ciRun: "pipeline", credential: "GitLab token" },
  "azure-devops": { name: "Azure DevOps", change: "pull request", changes: "pull requests", Change: "Pull request", Changes: "Pull requests", abbr: "PR", abbrs: "PRs", sigil: "!", ci: "pipelines", ciRun: "pipeline", credential: "Azure DevOps identity" },
  bitbucket: { name: "Bitbucket", change: "pull request", changes: "pull requests", Change: "Pull request", Changes: "Pull requests", abbr: "PR", abbrs: "PRs", sigil: "#", ci: "builds", ciRun: "build", credential: "Bitbucket token" },
  "bitbucket-dc": { name: "Bitbucket", change: "pull request", changes: "pull requests", Change: "Pull request", Changes: "Pull requests", abbr: "PR", abbrs: "PRs", sigil: "#", ci: "builds", ciRun: "build", credential: "Bitbucket token" },
};

/** True for Bitbucket Cloud and Bitbucket Data Center. */
export const isBitbucket = (kind: CodeHostKind | undefined): kind is "bitbucket" | "bitbucket-dc" => kind === "bitbucket" || kind === "bitbucket-dc";

/**
 * Which Bitbucket an address is: Cloud at bitbucket.org (or no address), Data Center anywhere
 * else. Bitbucket Cloud has no self-managed edition, so the address alone decides.
 */
export function bitbucketKind(web: string | undefined): "bitbucket" | "bitbucket-dc" {
  const raw = (web ?? "").trim();
  if (!raw) return "bitbucket";
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "bitbucket.org" || host === "www.bitbucket.org" || host === "api.bitbucket.org" ? "bitbucket" : "bitbucket-dc";
  } catch {
    return "bitbucket-dc";
  }
}

export function codeHostTerms(kind: CodeHostKind = "github"): CodeHostTerms {
  return TERMS[kind];
}

/**
 * The words for a list that mixes code hosts (gustwork#212): the hosts' own words when they all
 * call a change the same, else both ("PRs and MRs"). Each row still takes its own host's sigil.
 */
export function mixedHostTerms(kinds: readonly CodeHostKind[]): CodeHostTerms {
  const all = (kinds.length ? kinds : ["github" as const]).map((k) => TERMS[k]);
  const first = all[0]!;
  if (all.every((t) => t.change === first.change)) return all.every((t) => t.name === first.name) ? first : { ...first, name: "your code hosts", credential: "credentials" };
  return {
    name: "your code hosts",
    change: "pull or merge request",
    changes: "pull and merge requests",
    Change: "Pull or merge request",
    Changes: "Pull and merge requests",
    abbr: "PR or MR",
    abbrs: "PRs and MRs",
    sigil: first.sigil,
    ci: all.every((t) => t.ci === first.ci) ? first.ci : "CI",
    ciRun: all.every((t) => t.ciRun === first.ciRun) ? first.ciRun : "CI",
    credential: "credentials",
  };
}

/** Where a host's own cloud lives, used when no address is configured. */
export const DEFAULT_CODE_HOST_URLS: Record<CodeHostKind, string> = { github: "https://github.com", gitlab: "https://gitlab.com", "azure-devops": "https://dev.azure.com", bitbucket: "https://bitbucket.org", "bitbucket-dc": "" };

/**
 * The ref a host serves a change under: `refs/pull/7/head` on GitHub, `refs/merge-requests/7/head`
 * on GitLab, both kept after the branch is deleted, and `refs/pull-requests/7/from` on Bitbucket
 * Data Center (while the pull request is open). Azure DevOps has no head ref: `refs/pull/7/merge`
 * is a merge of the change into its target (its second parent is the head), and only while the
 * pull request is active (`changeRefIsMerge`).
 *
 * Bitbucket Cloud serves no such ref over git. Its runs carry the Data Center name all the
 * same, and its forge says which branch to fetch instead (`Forge.changeHead`).
 */
export function changeRef(kind: CodeHostKind | undefined, number: number): string {
  if (kind === "gitlab") return `refs/merge-requests/${number}/head`;
  if (kind === "azure-devops") return `refs/pull/${number}/merge`;
  if (isBitbucket(kind)) return `refs/pull-requests/${number}/from`;
  return `refs/pull/${number}/head`;
}

/**
 * True when `changeRef` is a merge commit rather than the change's head (Azure DevOps): the head
 * is its second parent (`HEAD^2` once fetched), and the ref goes away when the change completes.
 */
export const changeRefIsMerge = (kind: CodeHostKind | undefined): boolean => kind === "azure-devops";

/** The number of the change `ref` belongs to, when it is one of `changeRef`'s refs (any host's). */
export function changeRefNumber(ref: string): number | undefined {
  const m = /^refs\/(?:pull\/(\d+)\/(?:head|merge)|merge-requests\/(\d+)\/head|pull-requests\/(\d+)\/from)$/.exec(ref);
  return m ? Number(m[1] ?? m[2] ?? m[3]) : undefined;
}

/**
 * Where a repository's git remote lives under the host's address: `owner/name.git` on GitHub,
 * GitLab and Bitbucket Cloud, `organization/project/_git/repository` on Azure DevOps.
 */
export function repoGitPath(kind: CodeHostKind | undefined, repo: string): string {
  if (kind === "azure-devops") {
    const [org, project, name] = repo.split("/");
    return `${org}/${project}/_git/${name}`;
  }
  return `${repo}.git`;
}

/** GitLab: a group or project path starts with a letter, a digit or "_". */
const GITLAB_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
/** GitHub: a name may also start with "." or "-" ("acme/.github", "acme/-scratch"). */
const GITHUB_SEGMENT = /^[A-Za-z0-9_.-]+$/;
/** GitLab allows twenty levels of subgroups above a project. */
const MAX_GITLAB_SEGMENTS = 21;
/**
 * Azure DevOps: organization, project and repository. Azure allows spaces and more in project
 * and repository names; Gustwork takes the names that are safe in a URL path as they are.
 */
const AZURE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/**
 * Bitbucket: Cloud's workspace and repository slugs, Data Center's project key and repository
 * slug. A Data Center personal repository's owner is "~user".
 */
const BITBUCKET_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const BITBUCKET_OWNER = /^~?[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

/**
 * Whether `repo` names a repository the way `kind` does: "owner/name" on GitHub,
 * "group/project" or "group/subgroup/project" on GitLab, "organization/project/repository"
 * on Azure DevOps, "workspace/repo" on Bitbucket Cloud, "PROJECT/repo" (or "~user/repo") on
 * Bitbucket Data Center. Never a path with empty, "." or ".." segments, so it is safe to put in a URL path.
 */
export function isRepoPath(kind: CodeHostKind, repo: string): boolean {
  if (repo.length > 500) return false;
  const parts = repo.split("/");
  if (isBitbucket(kind)) {
    if (parts.length !== 2 || !BITBUCKET_SEGMENT.test(parts[1]!) || /^\.+$/.test(parts[1]!)) return false;
    return kind === "bitbucket-dc" ? BITBUCKET_OWNER.test(parts[0]!) : BITBUCKET_SEGMENT.test(parts[0]!);
  }
  const segment = kind === "gitlab" ? GITLAB_SEGMENT : kind === "azure-devops" ? AZURE_SEGMENT : GITHUB_SEGMENT;
  if (parts.some((p) => !segment.test(p) || /^\.+$/.test(p))) return false;
  if (kind === "gitlab") return parts.length >= 2 && parts.length <= MAX_GITLAB_SEGMENTS;
  return parts.length === (kind === "azure-devops" ? 3 : 2);
}

/**
 * A repository path on any host, lower or mixed case: two or more plain segments, none made
 * only of dots. For validating before the host is known, so it is as wide as the widest
 * host (GitHub's leading "." and "-", GitLab's subgroups).
 */
export const REPO_PATH = /^(?!\.+(?:\/|$))(?:~?[A-Za-z0-9_.@-]+)(?:\/(?!\.+(?:\/|$))[A-Za-z0-9_.-]+){1,20}$/;

/** How to say what a repository must look like, for a validation message. */
export function repoPathHint(kind: CodeHostKind): string {
  if (kind === "azure-devops") return '"organization/project/repository" (letters, digits, ".", "_" and "-")';
  if (kind === "gitlab") return '"group/project" (subgroups allowed: "group/subgroup/project")';
  if (kind === "bitbucket") return '"workspace/repository"';
  if (kind === "bitbucket-dc") return '"PROJECT/repository" (a personal repository: "~user/repository")';
  return '"owner/name"';
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Web addresses on a host. `web` is its base address, e.g. https://gitlab.example.com. */
export interface CodeHostLinks {
  repo(repo: string): string;
  branch(repo: string, branch: string): string;
  commit(repo: string, sha: string): string;
  /** A file at a commit; `line` and `endLine` select lines. */
  file(repo: string, commit: string, path: string, line?: number, endLine?: number): string;
  change(repo: string, number: number): string;
}

export function codeHostLinks(kind: CodeHostKind, web: string): CodeHostLinks {
  const base = (web || DEFAULT_CODE_HOST_URLS[kind]).replace(/\/+$/, "");
  if (kind === "bitbucket") {
    return {
      repo: (repo) => `${base}/${repo}`,
      branch: (repo, branch) => `${base}/${repo}/src/${encodePath(branch)}`,
      commit: (repo, sha) => `${base}/${repo}/commits/${sha}`,
      file: (repo, commit, path, line, endLine) => `${base}/${repo}/src/${commit}/${encodePath(path)}${line ? `#lines-${line}${endLine && endLine !== line ? `:${endLine}` : ""}` : ""}`,
      change: (repo, number) => `${base}/${repo}/pull-requests/${number}`,
    };
  }
  if (kind === "bitbucket-dc") {
    // "PROJ/repo" lives under /projects/PROJ, a personal "~user/repo" under /users/user.
    const home = (repo: string) => {
      const [owner = "", slug = ""] = repo.split("/");
      return owner.startsWith("~") ? `${base}/users/${encodeURIComponent(owner.slice(1))}/repos/${encodeURIComponent(slug)}` : `${base}/projects/${encodeURIComponent(owner)}/repos/${encodeURIComponent(slug)}`;
    };
    return {
      repo: (repo) => `${home(repo)}/browse`,
      branch: (repo, branch) => `${home(repo)}/browse?at=${encodeURIComponent(`refs/heads/${branch}`)}`,
      commit: (repo, sha) => `${home(repo)}/commits/${sha}`,
      file: (repo, commit, path, line, endLine) => `${home(repo)}/browse/${encodePath(path)}?at=${commit}${line ? `#${line}${endLine && endLine !== line ? `-${endLine}` : ""}` : ""}`,
      change: (repo, number) => `${home(repo)}/pull-requests/${number}`,
    };
  }
  if (kind === "azure-devops") {
    // `web` is the server (https://dev.azure.com, or Azure DevOps Server's address); the organization or collection is the repository's first part.
    const repoUrl = (repo: string) => `${base}/${repoGitPath(kind, repo)}`;
    return {
      repo: repoUrl,
      branch: (repo, branch) => `${repoUrl(repo)}?version=GB${encodeURIComponent(branch)}`,
      commit: (repo, sha) => `${repoUrl(repo)}/commit/${sha}`,
      file: (repo, commit, path, line, endLine) =>
        `${repoUrl(repo)}?path=${encodeURIComponent(`/${path}`)}&version=GC${commit}${line ? `&line=${line}&lineEnd=${endLine ?? line}&lineStartColumn=1&lineEndColumn=1&lineStyle=plain` : ""}&_a=contents`,
      change: (repo, number) => `${repoUrl(repo)}/pullrequest/${number}`,
    };
  }
  if (kind === "gitlab") {
    return {
      repo: (repo) => `${base}/${repo}`,
      branch: (repo, branch) => `${base}/${repo}/-/tree/${encodePath(branch)}`,
      commit: (repo, sha) => `${base}/${repo}/-/commit/${sha}`,
      file: (repo, commit, path, line, endLine) => `${base}/${repo}/-/blob/${commit}/${encodePath(path)}${line ? `#L${line}${endLine && endLine !== line ? `-${endLine}` : ""}` : ""}`,
      change: (repo, number) => `${base}/${repo}/-/merge_requests/${number}`,
    };
  }
  return {
    repo: (repo) => `${base}/${repo}`,
    branch: (repo, branch) => `${base}/${repo}/tree/${encodePath(branch)}`,
    commit: (repo, sha) => `${base}/${repo}/commit/${sha}`,
    file: (repo, commit, path, line, endLine) => `${base}/${repo}/blob/${commit}/${encodePath(path)}${line ? `#L${line}${endLine && endLine !== line ? `-L${endLine}` : ""}` : ""}`,
    change: (repo, number) => `${base}/${repo}/pull/${number}`,
  };
}

/**
 * Reads a change's number from what a person typed: "4821", "#4821", "!4821", or its
 * address on any host (".../pull/4821", ".../-/merge_requests/4821", ".../pullrequest/4821", ".../pull-requests/4821").
 */
export function parseChangeNumber(input: string): number | undefined {
  const t = input.trim();
  const m = /^[#!]?(\d{1,9})$/.exec(t) ?? /\/(?:pull|merge_requests|pullrequest|pull-requests)\/(\d{1,9})(?:[/?#].*)?$/.exec(t);
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** Whether the environment configures Azure DevOps: an organization and a way to sign in (docs/code-hosts.md). */
export const azureDevOpsInEnv = (env: Record<string, string | undefined>): boolean =>
  Boolean(env.AZURE_DEVOPS_ORG && (env.AZURE_DEVOPS_TOKEN || env.AZURE_DEVOPS_CLIENT_ID || env.AZURE_DEVOPS_MANAGED_IDENTITY));

/** What the setup checklist stored: a GitLab or Azure DevOps connection, and which Bitbucket a Bitbucket connection is for. */
export interface StoredCodeHosts {
  gitlab: boolean;
  azureDevOps?: boolean;
  bitbucket?: "bitbucket" | "bitbucket-dc" | null;
  /** A GitHub App created from the setup checklist. */
  github?: boolean;
  /**
   * The stored connection made first (`firstStoredHost`), when several are (gustwork#212): it stays
   * the default, so connecting another host never moves the workspaces that name none.
   */
  first?: CodeHostKind | null;
  /**
   * The default host recorded on the organization (`organizations.default_code_host`) once it was in
   * use (gustwork#212). It stays the default while it is still configured, however the other hosts
   * were added: in .env or in the setup checklist, before or after it.
   */
  recorded?: CodeHostKind | null;
}

/** The kind of the stored connection made first, from each kind's `created_at` (absent: not stored). */
export function firstStoredHost(rows: readonly (readonly [CodeHostKind, Date | null | undefined])[]): CodeHostKind | null {
  let first: [CodeHostKind, Date] | null = null;
  for (const [kind, at] of rows) if (at && (!first || at < first[1])) first = [kind, at];
  return first?.[0] ?? null;
}

/**
 * Which code host an install uses by default. Hosted Gustwork is GitHub only. Otherwise, in order:
 * `GUSTWORK_CODE_HOST` when set ("bitbucket" there means whichever Bitbucket `BITBUCKET_URL`
 * names); the default recorded on the organization (`stored.recorded`), while it is configured;
 * the connection stored first from the setup checklist (`stored.first`, gustwork#212), so
 * a host added later in .env never takes the default; GitLab, Bitbucket, then Azure DevOps, when only it is configured in the environment
 * (`GITLAB_TOKEN`, `BITBUCKET_TOKEN`, or `AZURE_DEVOPS_ORG` with a credential, without GitHub's
 * variables; GitLab and Bitbucket tokens together must be settled with `GUSTWORK_CODE_HOST`);
 * GitHub when it is configured there; then the host connected from the setup checklist; GitHub
 * when nothing says otherwise.
 */
export function chooseCodeHost(env: Record<string, string | undefined>, stored: StoredCodeHosts, hosted = false): CodeHostKind {
  if (hosted) return "github";
  const bitbucket = env.BITBUCKET_TOKEN ? bitbucketKind(env.BITBUCKET_URL) : (stored.bitbucket ?? bitbucketKind(env.BITBUCKET_URL));
  const explicit = env.GUSTWORK_CODE_HOST?.trim().toLowerCase();
  if (explicit) {
    if (explicit === "bitbucket") return bitbucket;
    if (!isCodeHostKind(explicit)) throw new Error(`GUSTWORK_CODE_HOST must be one of ${CODE_HOST_KINDS.join(", ")}, not "${env.GUSTWORK_CODE_HOST}"`);
    return explicit;
  }
  // The default recorded once it was in use (gustwork#212) keeps its place while it is configured,
  // whichever way another host was added. One no longer configured (switched away from) is ignored.
  const recorded = stored.recorded;
  if (recorded && configuredCodeHosts(env, stored).some((k) => sameCodeHost(k, recorded))) return isBitbucket(recorded) ? bitbucket : recorded;
  // A connection stored from the setup checklist keeps the default once made (gustwork#212): adding
  // another host's token to .env connects that host beside it and moves no workspace.
  if (stored.first) return stored.first;
  const github = Boolean(env.GITHUB_APP_ID || env.GITHUB_TOKEN);
  if (!github) {
    if (env.GITLAB_TOKEN && env.BITBUCKET_TOKEN) {
      throw new Error("Both GITLAB_TOKEN and BITBUCKET_TOKEN are set: set GUSTWORK_CODE_HOST to say which code host this install uses");
    }
    if (env.GITLAB_TOKEN) return "gitlab";
    if (env.BITBUCKET_TOKEN) return bitbucket;
    if (azureDevOpsInEnv(env)) return "azure-devops";
  }
  if (github) return "github";
  if (stored.gitlab) return "gitlab";
  if (stored.bitbucket) return stored.bitbucket;
  return stored.azureDevOps ? "azure-devops" : "github";
}

/**
 * The scope a code host connection serves, as the owner typed it (HALL-128): a GitLab group
 * (`acme/payments`), a Bitbucket workspace or workspace/project, or an Azure DevOps project.
 * Surrounding slashes and spaces go; an empty scope is the connection for every repository.
 * Throws, saying why, for a path no code host would accept.
 */
export function codeHostScopePath(input: string): string {
  const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (trimmed.length > 255) throw new Error("A scope is at most 255 characters long.");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f?#\\]/.test(trimmed)) throw new Error(`A scope is a path like acme/payments, without ?, # or \\: "${trimmed}"`);
  const parts = trimmed.split("/").map((p) => p.trim());
  if (parts.some((p) => !p || p === "." || p === "..")) throw new Error(`A scope is a path like acme/payments, without empty, . or .. parts: "${trimmed}"`);
  return parts.join("/");
}

/**
 * Every code host the install can reach (gustwork#212), the default one (`chooseCodeHost`) first,
 * then the others in a fixed order: GitHub, GitLab, Bitbucket, Azure DevOps. A host counts when its
 * settings are in the environment or the setup checklist stored a connection. The default is
 * listed even when nothing connects it yet, so a fresh install still has one host. Hosted
 * Gustwork is GitHub only.
 */
export function connectedCodeHosts(env: Record<string, string | undefined>, stored: StoredCodeHosts, hosted = false): CodeHostKind[] {
  const first = chooseCodeHost(env, stored, hosted);
  if (hosted) return [first];
  const out: CodeHostKind[] = [first];
  for (const kind of configuredCodeHosts(env, stored)) if (!out.some((k) => sameCodeHost(k, kind))) out.push(kind);
  return out;
}

/** Whether two kinds name the same connection: Bitbucket Cloud and Data Center share one. */
export const sameCodeHost = (a: CodeHostKind, b: CodeHostKind): boolean => a === b || (isBitbucket(a) && isBitbucket(b));

/**
 * The code hosts whose settings are in the environment or stored by the setup checklist, in a fixed
 * order (GitHub, GitLab, Bitbucket, Azure DevOps). Unlike `connectedCodeHosts`, a default nothing
 * configures (a fresh install's GitHub) isn't in it.
 */
export function configuredCodeHosts(env: Record<string, string | undefined>, stored: StoredCodeHosts): CodeHostKind[] {
  const out: CodeHostKind[] = [];
  if (env.GITHUB_APP_ID || env.GITHUB_TOKEN || stored.github) out.push("github");
  if (env.GITLAB_TOKEN || stored.gitlab) out.push("gitlab");
  // One Bitbucket at a time: the environment's wins over the stored one, as it does for the default.
  if (env.BITBUCKET_TOKEN) out.push(bitbucketKind(env.BITBUCKET_URL));
  else if (stored.bitbucket) out.push(stored.bitbucket);
  if (azureDevOpsInEnv(env) || stored.azureDevOps) out.push("azure-devops");
  return out;
}

/** What to set in the environment to connect a host there; GitHub's belongs in Admin → Setup. */
const CONNECT_IN_ENV: Partial<Record<CodeHostKind, string>> = {
  gitlab: "set GITLAB_TOKEN",
  bitbucket: "set BITBUCKET_TOKEN",
  "bitbucket-dc": "set BITBUCKET_TOKEN",
  "azure-devops": "set AZURE_DEVOPS_ORG with a credential",
};

/** What a person is told when work needs a code host that isn't connected: the same words before a session starts (web app) and in a run (worker). */
export const notConnectedMessage = (kind: CodeHostKind): string =>
  `${codeHostTerms(kind).name} isn't connected. An owner can connect it under Admin → Setup${CONNECT_IN_ENV[kind] ? `, or ${CONNECT_IN_ENV[kind]}` : ""}.`;

/**
 * What to record as the organization's default host (`StoredCodeHosts.recorded`), or null to leave
 * it as it is: the default chosen now, once something configures it and it differs from the one
 * recorded. Hosted Gustwork records nothing.
 */
export function defaultHostToRecord(env: Record<string, string | undefined>, stored: StoredCodeHosts, hosted = false): CodeHostKind | null {
  if (hosted) return null;
  const kind = chooseCodeHost(env, stored);
  if (stored.recorded === kind) return null;
  return configuredCodeHosts(env, stored).some((k) => sameCodeHost(k, kind)) ? kind : null;
}

/**
 * The code host a workspace is on: the one it names (`workspaces.code_host`), else the install's
 * default. Null is every workspace made before gustwork#212, and every one on a single-host install.
 */
export const workspaceCodeHost = (stored: string | null | undefined, fallback: CodeHostKind): CodeHostKind => (isCodeHostKind(stored) ? stored : fallback);

/**
 * What to store as a new workspace's code host, given the hosts the install reaches (`connectedCodeHosts`):
 * nothing on a single-host install, so its workspaces follow the install as before; the host itself
 * once there are more, so a later change of the default (`GUSTWORK_CODE_HOST`) moves no workspace.
 */
export const storedWorkspaceCodeHost = (kind: CodeHostKind, hosts: readonly CodeHostKind[]): CodeHostKind | null => (hosts.length > 1 ? kind : null);

// ── Workflow files a GitHub App may not push ────────────────────────────────

/** Where GitHub Actions workflows live. GitHub refuses a push that creates or changes a file here from a token without the `workflows` permission. */
export const WORKFLOWS_DIR = ".github/workflows";

/**
 * The workflow files GitHub names when it refuses a push for them ("refusing to allow a GitHub App
 * to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"), or an
 * empty list when it names none. Undefined for any other failure.
 */
export function workflowRefusal(output: string): string[] | undefined {
  if (!/refusing to allow .{0,80}? to (?:create or update|create|update|delete) workflow/i.test(output)) return undefined;
  return [...new Set([...output.matchAll(/workflow [`'"]([^`'"\n]+)[`'"]/gi)].map((m) => m[1]!))];
}

/**
 * What a person reads when a run stops because its change touches workflow files Gustwork may not
 * push. The way in is a push from the person's own clone: a take-over shell pushes with Gustwork's
 * credential too, and the run's unpushed commits go with its sandbox.
 */
export function workflowPushBlocked(files: string[], branch: string): string {
  const shown = files.slice(0, 20).map((f) => `- ${f}`);
  if (files.length > shown.length) shown.push(`- and ${files.length - shown.length} more`);
  return (
    `This change edits GitHub Actions workflows under \`${WORKFLOWS_DIR}/\`, which Gustwork's GitHub App is not allowed to push: it has no \`workflows\` permission. Nothing was pushed.\n` +
    (shown.length ? `${shown.join("\n")}\n` : "") +
    `Push the workflow change to the branch \`${branch}\` yourself, from your own clone (create the branch first if it is not on GitHub yet), then retry the step: the run carries on on top of your commit. ` +
    `Or retry the step and ask for the change without the workflow files.`
  );
}
