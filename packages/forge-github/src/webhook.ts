import { createHmac, timingSafeEqual } from "node:crypto";
import { commandForLabel, parseCommand, parseFixCommand, PermissionUnknown, RepoUnreachable, retryingFetch, safeUrl, type CodeIndexJob, type DeployReport, type DeployStatus, type FixTrigger, type IssueTrigger, type PullRequestEvent, type RetryOptions } from "@gustwork/core";
import { PermissionsNotGranted, type GitHubAuth } from "./auth";

/**
 * Checks GitHub's `X-Hub-Signature-256` header: "sha256=" plus the HMAC-SHA256
 * of the raw request body, keyed with the webhook secret. Verify before
 * parsing the body, and pass the bytes exactly as received.
 */
export function verifyWebhookSignature(secret: string, body: string | Uint8Array, header: string | null | undefined): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const ACTIONS = new Set(["opened", "reopened", "ready_for_review", "synchronize"]);
const SHA = /^[0-9a-f]{40,64}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/**
 * Reads a GitHub webhook delivery (the `X-GitHub-Event` name and the parsed
 * body). Returns null for anything that never starts a review: other events,
 * other pull request actions, or a payload that isn't shaped as expected.
 */
export function parsePullRequestEvent(event: string | null | undefined, payload: unknown): PullRequestEvent | null {
  if (event !== "pull_request") return null;
  const p = obj(payload);
  const pr = obj(p.pull_request);
  const head = obj(pr.head);
  const base = obj(pr.base);
  const repo = obj(p.repository).full_name;
  const action = p.action;
  if (typeof action !== "string" || !ACTIONS.has(action)) return null;
  if (typeof repo !== "string" || !REPO.test(repo)) return null;
  if (typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) return null;
  if (typeof head.sha !== "string" || !SHA.test(head.sha)) return null;
  if (typeof head.ref !== "string" || typeof base.ref !== "string" || !base.ref) return null;
  const headRepo = obj(head.repo).full_name;
  return {
    action: action as PullRequestEvent["action"],
    repo,
    number: pr.number,
    draft: pr.draft === true,
    baseRef: base.ref,
    headRef: head.ref,
    headSha: head.sha,
    before: action === "synchronize" && typeof p.before === "string" && SHA.test(p.before) ? p.before : undefined,
    // A deleted fork has no head repo; treat it as a fork too.
    fromFork: typeof headRepo !== "string" || headRepo.toLowerCase() !== repo.toLowerCase(),
    ...(typeof headRepo === "string" && REPO.test(headRepo) && headRepo.toLowerCase() !== repo.toLowerCase() ? { headRepo } : {}),
    authorIsBot: obj(pr.user).type === "Bot",
  };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/**
 * GitHub webhooks that start work from an issue:
 *
 * - labelling an issue `gustwork` starts a plan session for it;
 * - labelling it `gustwork:flaky` starts the flaky-test fixer;
 * - a comment `/gustwork plan`, `/gustwork implement` or `/gustwork fix-flaky` does the same,
 *   and any text after the command is passed on as extra instructions.
 *
 * Only people who may push to the repository can start work with a comment (`mayStartWork`);
 * labels already need triage access on GitHub. A workspace can ask for
 * more, a linked Gustwork account (gustwork#225): that is decided where the work starts
 * (apps/web/lib/issue-starters.ts), from the `senderId` read here.
 */

export { FLAKY_LABEL, issueKey, parseCommand, PLAN_LABEL, type IssueCommand, type IssueTrigger } from "@gustwork/core";

interface Payload {
  action?: string;
  label?: { name?: string };
  comment?: { id?: number; body?: string; user?: { login?: string; type?: string; id?: number } };
  issue?: { number?: number; title?: string; body?: string | null; html_url?: string; pull_request?: unknown; state?: string };
  repository?: { full_name?: string };
  sender?: { login?: string; type?: string; id?: number };
}

/** GitHub's numeric id of the person behind an event, as `IssueTrigger.senderId`; nothing for a bot, an app or an odd payload. */
function personId(user: { type?: string; id?: number } | undefined): { senderId?: string } {
  return user && user.type === "User" && typeof user.id === "number" && Number.isSafeInteger(user.id) && user.id > 0 ? { senderId: String(user.id) } : {};
}

/**
 * Turns a webhook delivery into work to start, or explains why it is ignored.
 * `event` is the `X-GitHub-Event` header. `check`: who wrote the `/gustwork` comment. Anyone who can
 * see an issue can comment on it, so the caller asks `mayStartWork` about them before starting anything.
 */
export function parseIssueTrigger(event: string, payload: unknown): { trigger: IssueTrigger; check?: { login: string } } | { ignored: string } {
  const p = (payload ?? {}) as Payload;
  const repo = p.repository?.full_name;
  const issue = p.issue;
  if (!repo || !REPO.test(repo) || !issue || typeof issue.number !== "number") return { ignored: "not an issue event" };
  if (issue.pull_request) return { ignored: "pull requests are not issues" };
  const ref = {
    tracker: "github" as const,
    repo,
    number: issue.number,
    url: issue.html_url ?? "",
    title: issue.title ?? "",
    body: issue.body ?? "",
  };

  if (event === "issues") {
    if (p.action !== "labeled") return { ignored: `issues.${p.action}` };
    const command = commandForLabel(p.label?.name ?? "");
    if (!command) return { ignored: `label "${p.label?.name ?? ""}"` };
    return { trigger: { command, issue: ref, sender: p.sender?.login ?? "", ...personId(p.sender), instructions: "" } };
  }

  if (event === "issue_comment") {
    if (p.action !== "created") return { ignored: `issue_comment.${p.action}` };
    const c = p.comment;
    // Bots include Gustwork itself: its own comments must never start work.
    if (c?.user?.type === "Bot" || p.sender?.type === "Bot") return { ignored: "comment by a bot" };
    const parsed = parseCommand(c?.body ?? "");
    if (!parsed) return { ignored: "no /gustwork command" };
    // The comment's author, as for `sender`: who wrote the command, not who GitHub says sent the event.
    const author = c?.user?.login ? c.user : p.sender;
    if (!author?.login) return { ignored: "the comment names no user" };
    return { trigger: { ...parsed, issue: ref, sender: author.login, ...personId(author) }, check: { login: author.login } };
  }

  return { ignored: `event ${event}` };
}

/**
 * A `/gustwork fix` comment in a pull request's conversation (#180): GitHub delivers it as an
 * `issue_comment` whose issue is a pull request. The route asks `mayStartWork` about `check` before
 * anything starts, because the delivery itself doesn't prove write access.
 */
export function parseFixTrigger(event: string | null | undefined, payload: unknown): { trigger: FixTrigger; check: { login: string } } | { ignored: string } {
  if (event !== "issue_comment") return { ignored: `event ${event ?? ""}` };
  const p = (payload ?? {}) as Payload;
  const repo = p.repository?.full_name;
  const issue = p.issue;
  if (!repo || !REPO.test(repo) || !issue || typeof issue.number !== "number" || !Number.isInteger(issue.number) || issue.number <= 0) return { ignored: "not a pull request comment" };
  if (!issue.pull_request) return { ignored: "an issue, not a pull request" };
  if (p.action !== "created") return { ignored: `issue_comment.${p.action}` };
  const c = p.comment;
  // Bots include Gustwork itself: its own comments must never start work.
  if (c?.user?.type === "Bot" || p.sender?.type === "Bot") return { ignored: "comment by a bot" };
  const parsed = parseFixCommand(c?.body ?? "");
  if (!parsed) return { ignored: "no /gustwork fix command" };
  if (issue.state && issue.state !== "open") return { ignored: "the pull request is closed" };
  const login = (c?.user?.login ?? p.sender?.login ?? "").slice(0, 100);
  if (!login) return { ignored: "the comment names no user" };
  return { trigger: { repo, pr: issue.number, sender: login, instructions: parsed.instructions, ...(Number.isSafeInteger(c?.id) ? { comment: { id: String(c!.id), thread: `comment:${c!.id}` } } : {}) }, check: { login } };
}

/**
 * Whether the person behind a `/gustwork` comment, on an issue or a pull request, may push to the
 * repository: the bar for having an agent write to it, and the one the other code hosts are asked for.
 *
 * GitHub is asked for their permission on this repository. The comment's `author_association` can't
 * answer it: an App that may not read the organization's members, as Gustwork's may not, is told
 * nothing of a private membership, GitHub's default (gustwork#385), and a member or a collaborator may
 * be able to read only. When GitHub won't say, the answer is no. When it can't (it is down, out of reach
 * or limits how often Gustwork may ask), this throws PermissionUnknown: nobody sends the comment again.
 */
export async function mayStartWork(auth: GitHubAuth, repo: string, login: string, opts: { api?: string; fetch?: typeof fetch; retry?: RetryOptions } = {}): Promise<boolean> {
  const api = (opts.api ?? "https://api.github.com").replace(/\/+$/, "");
  try {
    const res = await retryingFetch(opts.fetch ?? fetch, opts.retry)(`${api}/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${await auth.token(repo)}`, "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok) {
      const limited = res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(await res.text())));
      if (limited || res.status >= 500) throw new Error(`GitHub answered ${res.status}`);
      return false;
    }
    // "write" covers the Maintain role, "read" the Triage role.
    const body = (await res.json()) as { permission?: string };
    return body.permission === "admin" || body.permission === "write";
  } catch (err) {
    if (err instanceof RepoUnreachable || err instanceof PermissionsNotGranted) return false;
    throw new PermissionUnknown(`GitHub couldn't say whether @${login} may push to ${repo}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Webhook deliveries that change what the code search index (#71) should hold:
 * a push to a repository's default branch re-indexes it; the App being
 * installed, removed or given other repositories, and repositories being
 * renamed, moved, archived or deleted, re-read which repositories it may index.
 * Installation events reach every GitHub App; `push` and `repository` need
 * those events subscribed (README, "GitHub App").
 */
export function parseCodeIndexEvent(event: string | null | undefined, payload: unknown): CodeIndexJob | null {
  const p = obj(payload);
  if (event === "push") {
    const repo = obj(p.repository);
    const name = repo.full_name;
    if (typeof name !== "string" || !REPO.test(name) || name.split("/").some((part) => /^\.+$/.test(part)) || p.deleted === true) return null;
    return typeof repo.default_branch === "string" && p.ref === `refs/heads/${repo.default_branch}` ? { repo: name } : null;
  }
  if (event === "installation" || event === "installation_repositories") return { discover: true };
  if (event === "repository" && typeof p.action === "string" && ["created", "deleted", "renamed", "transferred", "archived", "unarchived", "privatized", "publicized"].includes(p.action)) {
    return { discover: true };
  }
  return null;
}

/*
 * Following merged pull requests to their deploys (docs/deploys.md): a merged
 * `pull_request` gives the merge commit of a PR Gustwork opened, and
 * `deployment_status` says where a commit was deployed. Gustwork only reads
 * these; it never creates deployments or statuses.
 */

export interface MergedPullRequest {
  /** "owner/name", lower case. */
  repo: string;
  number: number;
  url: string;
  mergeSha: string;
  mergedAt: Date;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** A `pull_request` event for a merge, or null for every other action. */
export function parseMergedPullRequest(event: string | null | undefined, payload: unknown): MergedPullRequest | null {
  if (event !== "pull_request") return null;
  const p = obj(payload);
  const pr = obj(p.pull_request);
  const repo = str(obj(p.repository).full_name);
  const sha = str(pr.merge_commit_sha);
  const url = str(pr.html_url);
  if (p.action !== "closed" || pr.merged !== true || !repo || !REPO.test(repo) || !url) return null;
  if (!sha || !SHA.test(sha.toLowerCase()) || typeof pr.number !== "number" || !Number.isInteger(pr.number) || pr.number <= 0) return null;
  return { repo: repo.toLowerCase(), number: pr.number, url, mergeSha: sha.toLowerCase(), mergedAt: new Date(str(pr.merged_at) ?? Date.now()) };
}

/** Deploy systems that roll back automatically often report it as a failure that says so. */
const ROLLBACK = /\broll(?:ed|ing)?[\s-]?back\b|\brollback\b|\breverted\b/i;

/**
 * GitHub's states, in Gustwork's words. Only a failure that says it rolled back counts as a
 * rollback: a `success` that mentions one is the deploy of the older, good commit that the
 * rollback restored, and that commit's run did nothing wrong. `inactive` means a newer
 * deploy to the same environment replaced this one, which is neither, so it is ignored.
 * GitHub has no rollback state of its own; the API (`status: rolled_back`) is the reliable path.
 */
function statusOf(state: string, description: string | null): DeployStatus | null {
  switch (state) {
    case "queued":
    case "pending":
      return "queued";
    case "in_progress":
      return "in_progress";
    case "success":
      return "success";
    case "failure":
    case "error":
      return description && ROLLBACK.test(description) ? "rolled_back" : "failure";
    default:
      return null;
  }
}

/** A `deployment_status` event as a deploy report, or null when there is nothing to record. */
export function parseDeploymentStatus(event: string | null | undefined, payload: unknown): DeployReport | null {
  if (event !== "deployment_status") return null;
  const p = obj(payload);
  const ds = obj(p.deployment_status);
  const d = obj(p.deployment);
  const repo = str(obj(p.repository).full_name);
  const sha = str(d.sha);
  const description = str(ds.description)?.slice(0, 500) ?? null;
  const status = statusOf(String(ds.state ?? ""), description);
  if (!repo || !REPO.test(repo) || !sha || !/^[0-9a-f]{40}$/i.test(sha) || !status) return null;
  return {
    repo: repo.toLowerCase(),
    sha: sha.toLowerCase(),
    environment: (str(ds.environment) ?? str(d.environment) ?? "production").slice(0, 100),
    status,
    url: safeUrl(ds.environment_url) ?? safeUrl(ds.target_url),
    logUrl: safeUrl(ds.log_url) ?? safeUrl(ds.target_url),
    description,
    externalId: d.id === undefined || d.id === null ? null : `github:${String(d.id)}`,
    pr: null,
  };
}

/*
 * Hosted (HALL-50, docs/hosted.md section 2): one public App for every organization. Every
 * delivery names its installation, which says which organization (if any) it is for.
 */

/** The installation a delivery belongs to (`installation.id`), or null. */
export function webhookInstallationId(payload: unknown): number | null {
  const id = obj(obj(payload).installation).id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export interface InstallationLifecycle {
  action: "seen" | "deleted" | "suspend" | "unsuspend";
  installationId: number;
  account: { id: number; login: string; type: "User" | "Organization" };
  sender: { id: number; login: string } | null;
  suspendedAt: Date | null;
}

/**
 * `installation` events (created, deleted, suspend, unsuspend, new_permissions_accepted) and
 * `installation_repositories`: what to record about the installation. Null for anything else or
 * a payload not shaped as expected.
 */
export function parseInstallationEvent(event: string | null | undefined, payload: unknown): InstallationLifecycle | null {
  if (event !== "installation" && event !== "installation_repositories") return null;
  const p = obj(payload);
  const inst = obj(p.installation);
  const account = obj(inst.account);
  const sender = obj(p.sender);
  const installationId = webhookInstallationId(payload);
  const id = account.id;
  const login = account.login;
  const type = account.type === "Organization" ? "Organization" : account.type === "User" ? "User" : null;
  if (!installationId || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof login !== "string" || !login || !type) return null;
  const suspended = typeof inst.suspended_at === "string" && !Number.isNaN(Date.parse(inst.suspended_at)) ? new Date(inst.suspended_at) : null;
  const action = event === "installation" && (p.action === "deleted" || p.action === "suspend" || p.action === "unsuspend") ? p.action : "seen";
  return {
    action,
    installationId,
    account: { id, login: login.slice(0, 100), type },
    sender: typeof sender.id === "number" && typeof sender.login === "string" ? { id: sender.id, login: sender.login.slice(0, 100) } : null,
    suspendedAt: action === "suspend" ? (suspended ?? new Date()) : action === "unsuspend" ? null : suspended,
  };
}
