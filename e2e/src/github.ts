import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, paths } from "./env";

/**
 * The suite's own view of GitHub, with the token of a person (GUSTWORK_E2E_GITHUB_TOKEN): it puts
 * the fixture repository back to a known state, and does what people do in the story (open an
 * issue, mark a pull request ready, merge it). Gustwork never sees this token.
 */

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function gh<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${env.githubApi}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.githubToken}`,
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new GitHubError(res.status, `GitHub ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (res.status === 204 ? null : await res.json()) as T;
}

const repo = () => `/repos/${env.repo}`;

/** api.github.com/graphql, and on a GitHub Enterprise Server <host>/api/graphql next to <host>/api/v3. */
export const graphqlUrl = (api = env.githubApi) => `${api.replace(/\/v3$/, "")}/graphql`;

async function paged<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 10; page++) {
    const rows = await gh<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

export interface PullRequest {
  number: number;
  html_url: string;
  state: "open" | "closed";
  draft: boolean;
  merged?: boolean;
  title: string;
  head: { ref: string; sha: string };
  base: { ref: string };
}

/** In e2e/fixture, so on the default branch of every repository the suite has published to. */
export const FIXTURE_MARKER = ".gustwork-e2e-fixture";

/**
 * resetFixture closes everything open and force-pushes over the default branch, which can't be
 * undone. So before it touches GUSTWORK_E2E_REPO, the repository must be the fixture already (it has
 * the marker file) or be empty (the first publish). Anything else is most likely a mistyped or
 * copied setting; GUSTWORK_E2E_ADOPT_REPO, set to the same owner/name, says it is meant.
 */
export async function assertFixtureTarget(): Promise<void> {
  const status = (path: string) =>
    gh("GET", `${repo()}${path}`).then(
      () => 200,
      (e: unknown) => {
        if (e instanceof GitHubError && (e.status === 404 || e.status === 409)) return e.status;
        throw e;
      },
    );
  if ((await status(`/contents/${FIXTURE_MARKER}`)) === 200) return;
  if ((await status("/commits?per_page=1")) === 409) return; // 409: the repository has no commits
  if (process.env.GUSTWORK_E2E_ADOPT_REPO?.trim().toLowerCase() === env.repo.toLowerCase()) return;
  throw new Error(
    `${env.repo} is not the fixture repository: it has commits and no ${FIXTURE_MARKER} file on its default branch. ` +
      `The suite would close its pull requests and issues and force-push over its default branch, so it stops here. ` +
      `Check GUSTWORK_E2E_REPO. To turn this repository into the fixture anyway, run once with GUSTWORK_E2E_ADOPT_REPO=${env.repo}.`,
  );
}

/**
 * Puts the fixture repository back to e2e/fixture: one commit on the default branch, no open
 * pull requests or issues from earlier runs, no `gustwork/` branches. Every run starts from here,
 * so yesterday's merged pull request can't change today's result.
 */
export async function resetFixture(): Promise<{ sha: string; branch: string }> {
  await assertFixtureTarget();
  const { default_branch: branch } = await gh<{ default_branch: string }>("GET", repo());
  for (const pr of await paged<PullRequest>(`${repo()}/pulls?state=open`)) {
    await gh("PATCH", `${repo()}/pulls/${pr.number}`, { state: "closed" });
  }
  for (const issue of await paged<{ number: number; pull_request?: unknown }>(`${repo()}/issues?state=open`)) {
    if (!issue.pull_request) await gh("PATCH", `${repo()}/issues/${issue.number}`, { state: "closed" });
  }
  for (const ref of await paged<{ ref: string }>(`${repo()}/git/matching-refs/heads/gustwork/`)) {
    await gh("DELETE", `${repo()}/git/${ref.ref}`).catch(() => {});
  }
  for (const name of ["gustwork", "gustwork:flaky"]) {
    await gh("POST", `${repo()}/labels`, { name, color: "5b5bd6" }).catch((e: unknown) => {
      if (!(e instanceof GitHubError) || e.status !== 422) throw e; // 422: it exists already
    });
  }

  const dir = mkdtempSync(join(tmpdir(), "gustwork-e2e-fixture-"));
  try {
    cpSync(paths.fixture, dir, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q", "-b", branch);
    git("add", "-A");
    git("-c", "user.name=gustwork-e2e", "-c", "user.email=e2e@gustwork.test", "commit", "-q", "-m", "Fixture for Gustwork's end-to-end suite");
    // The token goes in a header for this one command, never into the URL, the config or the log.
    const basic = Buffer.from(`x-access-token:${env.githubToken}`).toString("base64");
    try {
      git("-c", `http.extraHeader=Authorization: Basic ${basic}`, "push", "-q", "--force", `${env.githubWeb}/${env.repo}.git`, `HEAD:refs/heads/${branch}`);
    } catch (e) {
      throw new Error(`Couldn't push the fixture to ${env.repo}. The token needs Contents and Workflows write access, and ${branch} must not be protected.\n${String((e as { stderr?: string }).stderr ?? e).replaceAll(basic, "***").slice(-600)}`);
    }
    return { sha: git("rev-parse", "HEAD"), branch };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const pullRequest = (number: number) => gh<PullRequest>("GET", `${repo()}/pulls/${number}`);

export const pullRequestFiles = async (number: number) => (await paged<{ filename: string; patch?: string }>(`${repo()}/pulls/${number}/files`)).map((f) => ({ path: f.filename, patch: f.patch ?? "" }));

export const reviews = (number: number) => paged<{ user: { login: string; type: string }; state: string; body: string }>(`${repo()}/pulls/${number}/reviews`);

export async function checkRuns(sha: string) {
  const r = await gh<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>("GET", `${repo()}/commits/${sha}/check-runs?per_page=100`);
  return r.check_runs;
}

/** What the engineer does once the AI review is in: take the pull request out of draft and merge it. */
export async function markReadyAndMerge(number: number): Promise<{ sha: string }> {
  const pr = await gh<PullRequest & { node_id: string }>("GET", `${repo()}/pulls/${number}`);
  if (pr.draft) {
    // Only GraphQL can take a pull request out of draft.
    const res = await fetch(graphqlUrl(), {
      method: "POST",
      headers: { authorization: `Bearer ${env.githubToken}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }", variables: { id: pr.node_id } }),
    });
    const json = (await res.json()) as { errors?: { message: string }[] };
    if (!res.ok || json.errors?.length) throw new Error(`Couldn't mark #${number} ready for review: ${json.errors?.[0]?.message ?? res.status}`);
  }
  return gh<{ sha: string }>("PUT", `${repo()}/pulls/${number}/merge`, { merge_method: "squash" });
}

export async function createIssue(input: { title: string; body: string; labels?: string[] }) {
  return gh<{ number: number; html_url: string; title: string; body: string; user: { login: string } }>("POST", `${repo()}/issues`, input);
}

export const issueComments = (number: number) => paged<{ body: string; user: { login: string; type: string } }>(`${repo()}/issues/${number}/comments`);

export const prNumberOf = (url: string) => Number(/\/pull\/(\d+)/.exec(url)?.[1]);
