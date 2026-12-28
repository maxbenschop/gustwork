import { createHash, timingSafeEqual } from "node:crypto";
import { commandForLabels, isRepoPath, parseCommand, parseFixCommand, safeUrl, type CodeIndexJob, type DeployReport, type DeployStatus, type FixTrigger, type IssueTrigger, type PullRequestEvent } from "@gustwork/core";
import { projectId, type GitLabClient } from "./client";

/*
 * GitLab webhooks, turned into the same host-neutral events GitHub's are
 * (docs/code-hosts.md). GitLab does not sign deliveries: it sends the secret
 * token the hook was created with in `X-Gitlab-Token`.
 */

/** Checks `X-Gitlab-Token` against the webhook's secret without leaking how much of it matched. */
export function verifyWebhookToken(secret: string, header: string | null | undefined): boolean {
  if (!secret || !header) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(header), digest(secret));
}

const SHA = /^[0-9a-f]{40,64}$/;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** The project a delivery is about, when its path is one that is safe to use. */
function projectOf(payload: unknown): string | null {
  const path = obj(obj(payload).project).path_with_namespace;
  return typeof path === "string" && isRepoPath("gitlab", path) ? path : null;
}

/**
 * The accounts GitLab makes for group and project access tokens. Gustwork itself posts as
 * one. The webhook does not say whether a user is a bot, so this is the only kind it can tell.
 */
export const TOKEN_BOT = /^(?:project|group)_\d+_bot(?:_[0-9a-f]+)?$/;

/**
 * A `Merge Request Hook` that may call for a review: opened, reopened, taken out of draft,
 * or pushed to. Null for anything else.
 */
export function parseMergeRequestEvent(event: string | null | undefined, payload: unknown): PullRequestEvent | null {
  if (event !== "Merge Request Hook") return null;
  const p = obj(payload);
  const mr = obj(p.object_attributes);
  const repo = projectOf(payload);
  const headSha = obj(mr.last_commit).id;
  if (!repo || !positive(mr.iid) || mr.state !== "opened") return null;
  if (typeof headSha !== "string" || !SHA.test(headSha)) return null;
  if (typeof mr.source_branch !== "string" || typeof mr.target_branch !== "string" || !mr.target_branch) return null;
  const draftChange = obj(obj(p.changes).draft);
  const before = str(mr.oldrev);
  let action: PullRequestEvent["action"];
  if (mr.action === "open") action = "opened";
  else if (mr.action === "reopen") action = "reopened";
  else if (mr.action === "update" && before && SHA.test(before)) action = "synchronize";
  else if (mr.action === "update" && draftChange.previous === true && draftChange.current === false) action = "ready_for_review";
  else return null;
  return {
    action,
    repo,
    number: mr.iid,
    draft: mr.draft === true || mr.work_in_progress === true,
    baseRef: mr.target_branch,
    headRef: mr.source_branch,
    headSha,
    before: action === "synchronize" ? before! : undefined,
    fromFork: mr.source_project_id !== mr.target_project_id,
    ...(mr.source_project_id !== mr.target_project_id && typeof obj(mr.source).path_with_namespace === "string" && obj(mr.source).path_with_namespace ? { headRepo: String(obj(mr.source).path_with_namespace) } : {}),
    // Whoever acted. On "open" that is the author; GitLab doesn't send the author's account otherwise.
    authorIsBot: TOKEN_BOT.test(String(obj(p.user).username ?? "")),
  };
}

export interface MergedMergeRequest {
  /** The project's full path, lower case. */
  repo: string;
  number: number;
  url: string;
  mergeSha: string;
  mergedAt: Date;
}

/** A `Merge Request Hook` for a merge, or null. A fast-forward merge has no merge commit: its head commit is what landed. */
export function parseMergedMergeRequest(event: string | null | undefined, payload: unknown): MergedMergeRequest | null {
  if (event !== "Merge Request Hook") return null;
  const mr = obj(obj(payload).object_attributes);
  const repo = projectOf(payload);
  const url = safeUrl(mr.url);
  const sha = (str(mr.merge_commit_sha) ?? str(mr.squash_commit_sha) ?? str(obj(mr.last_commit).id))?.toLowerCase();
  if (mr.action !== "merge" || mr.state !== "merged" || !repo || !url || !positive(mr.iid) || !sha || !SHA.test(sha)) return null;
  const at = Date.parse(str(mr.merged_at) ?? str(mr.updated_at) ?? "");
  return { repo: repo.toLowerCase(), number: mr.iid, url, mergeSha: sha, mergedAt: new Date(Number.isNaN(at) ? Date.now() : at) };
}

/** A `Push Hook` to a project's default branch re-indexes it for code search. Null for other pushes and deletions. */
export function parseCodeIndexEvent(event: string | null | undefined, payload: unknown): CodeIndexJob | null {
  if (event !== "Push Hook") return null;
  const p = obj(payload);
  const repo = projectOf(payload);
  const branch = obj(p.project).default_branch;
  if (!repo || typeof branch !== "string" || p.ref !== `refs/heads/${branch}` || /^0+$/.test(String(p.after ?? "0"))) return null;
  return { repo };
}

export type GitLabIssueTrigger =
  | {
      trigger: IssueTrigger;
      /**
       * Set when the webhook can't vouch for the person who caused it: a comment command, or an
       * issue opened with the label already on it. The GitLab user id and the least role they
       * need. The caller must check it (`mayStartWork`) before starting anything.
       */
      check?: { user: number; role: StartRole };
    }
  | { ignored: string };

/**
 * GitLab webhooks that start work from an issue, like GitHub's:
 *
 * - an issue opened with, or given, the `gustwork` label starts a plan session;
 * - the `gustwork:flaky` label starts the flaky-test fixer;
 * - a comment `/gustwork plan`, `/gustwork implement` or `/gustwork fix-flaky` does the same.
 *
 * Labelling an existing issue needs the Planner role or higher on GitLab, so the event is
 * proof enough. Two ways in prove nothing, and carry `check` for the caller to verify:
 * anyone who can see an issue can comment on it, and a Guest, who cannot read a private
 * project's code, can set labels on an issue while opening it.
 */
export function parseIssueTrigger(event: string | null | undefined, payload: unknown): GitLabIssueTrigger {
  const p = obj(payload);
  const repo = projectOf(payload);
  const user = obj(p.user);
  const sender = typeof user.username === "string" ? user.username.slice(0, 100) : "";
  if (!repo) return { ignored: "no project" };

  if (event === "Issue Hook") {
    const issue = obj(p.object_attributes);
    if (!positive(issue.iid)) return { ignored: "not an issue event" };
    if (issue.state !== "opened") return { ignored: "the issue is closed" };
    const titles = (list: unknown) => (Array.isArray(list) ? list.map((l) => String(obj(l).title ?? "")) : []);
    let added: string[];
    const opened = issue.action === "open";
    if (opened) added = titles(p.labels);
    else if (issue.action === "update") {
      const change = obj(obj(p.changes).labels);
      const before = new Set(titles(change.previous));
      added = titles(change.current).filter((t) => !before.has(t));
    } else return { ignored: `issue ${String(issue.action ?? "event")}` };
    const command = commandForLabels(added);
    if (!command) return { ignored: added.length ? `label "${added.join('", "').slice(0, 200)}"` : "no label added" };
    const trigger = { command, issue: ref(repo, issue), sender, instructions: "" };
    if (!opened) return { trigger };
    // The author, not the sender: they are the same person for a new issue, and the author is the one who chose its labels.
    const author = positive(issue.author_id) ? issue.author_id : user.id;
    if (!positive(author)) return { ignored: "the issue names no author" };
    return { trigger, check: { user: author, role: "planner" } };
  }

  if (event === "Note Hook") {
    const note = obj(p.object_attributes);
    if (note.noteable_type !== "Issue") return { ignored: `a comment on a ${String(note.noteable_type ?? "thing").toLowerCase()}, not an issue` };
    const issue = obj(p.issue);
    if (!positive(issue.iid)) return { ignored: "not an issue comment" };
    // Bots include Gustwork itself: its own comments must never start work.
    if (note.system === true || TOKEN_BOT.test(sender)) return { ignored: "comment by a bot" };
    const parsed = parseCommand(typeof note.note === "string" ? note.note : "");
    if (!parsed) return { ignored: "no /gustwork command" };
    if (!positive(user.id)) return { ignored: "the comment names no user" };
    return { trigger: { ...parsed, issue: ref(repo, issue), sender }, check: { user: user.id, role: "developer" } };
  }

  return { ignored: `event ${String(event ?? "")}` };
}

export type GitLabFixTrigger =
  | {
      trigger: FixTrigger;
      /** The commenter's GitLab user id. The caller must check it (`mayStartWork`, Developer) before starting anything. */
      check: { user: number };
    }
  | { ignored: string };

/**
 * A `/gustwork fix` comment on a merge request (#180): a `Note Hook` whose note is on a merge
 * request, in a thread, on a line of the diff or on its own. Anyone who can see a merge request
 * can comment on it, so the delivery proves nothing: `check` names the commenter for the caller
 * to verify with `mayStartWork` (Developer, the lowest role that can push).
 */
export function parseFixTrigger(event: string | null | undefined, payload: unknown): GitLabFixTrigger {
  if (event !== "Note Hook") return { ignored: `event ${String(event ?? "")}` };
  const p = obj(payload);
  const repo = projectOf(payload);
  if (!repo) return { ignored: "no project" };
  const note = obj(p.object_attributes);
  if (note.noteable_type !== "MergeRequest") return { ignored: `a comment on a ${String(note.noteable_type ?? "thing").toLowerCase()}, not a merge request` };
  const mr = obj(p.merge_request);
  if (!positive(mr.iid)) return { ignored: "not a merge request comment" };
  // An edited comment is delivered again; only writing one is a command. Older GitLabs send no action.
  if (typeof note.action === "string" && note.action !== "create") return { ignored: `comment ${note.action}` };
  const user = obj(p.user);
  const sender = typeof user.username === "string" ? user.username.slice(0, 100) : "";
  // Bots include Gustwork itself: its own comments must never start work.
  if (note.system === true || TOKEN_BOT.test(sender)) return { ignored: "comment by a bot" };
  const parsed = parseFixCommand(typeof note.note === "string" ? note.note : "");
  if (!parsed) return { ignored: "no /gustwork fix command" };
  if (mr.state !== "opened") return { ignored: `the merge request is ${mr.state === "merged" ? "merged" : "closed"}` };
  if (!sender || !positive(user.id)) return { ignored: "the comment names no user" };
  const comment = positive(note.id) && typeof note.discussion_id === "string" && note.discussion_id ? { comment: { id: String(note.id), thread: note.discussion_id } } : {};
  return { trigger: { repo, pr: mr.iid, sender, instructions: parsed.instructions, ...comment }, check: { user: user.id } };
}

function ref(repo: string, issue: Record<string, unknown>) {
  return {
    tracker: "gitlab" as const,
    repo,
    number: issue.iid as number,
    url: safeUrl(issue.url) ?? "",
    title: typeof issue.title === "string" ? issue.title : "",
    body: typeof issue.description === "string" ? issue.description : "",
  };
}

/**
 * The least role someone needs to start work. "developer" for a comment command: the lowest
 * role that can push branches and open merge requests. "planner" for an issue opened with
 * the label: the lowest that can label an issue that already exists, so opening one with
 * the label gives nobody more than labelling does.
 */
export type StartRole = "planner" | "developer";

/** GitLab's access levels (Guest is 10, Reporter 20). */
const ACCESS_LEVEL: Record<StartRole, number> = { planner: 15, developer: 30 };

/**
 * Whether a person may start work: `role` or higher on the project, directly or through a
 * group. GitHub is asked the same question about write access to the repository.
 *
 * A `/gustwork fix` comment on a merge request (`parseFixTrigger`) is checked here too, with
 * "developer": having an agent push commits to a merge request takes the role that may push.
 */
export async function mayStartWork(client: GitLabClient, repo: string, userId: number, role: StartRole = "developer"): Promise<boolean> {
  const res = await client.request("GET", `/projects/${projectId(repo)}/members/all/${userId}`);
  if (!res.ok) return false;
  const member = (await res.json()) as { access_level?: number; state?: string };
  return (member.access_level ?? 0) >= ACCESS_LEVEL[role] && (member.state ?? "active") === "active";
}

/** GitLab's deployment states, in Gustwork's words. GitLab has no rollback state: a rollback is a new deployment of an older commit. */
function deployStatus(status: string): DeployStatus | null {
  switch (status) {
    case "created":
    case "blocked":
      return "queued";
    case "running":
      return "in_progress";
    case "success":
      return "success";
    case "failed":
    case "canceled":
      return "failure";
    default:
      return null;
  }
}

/** A `Deployment Hook` as a deploy report, or null when there is nothing to record. */
export function parseDeployment(event: string | null | undefined, payload: unknown): DeployReport | null {
  if (event !== "Deployment Hook") return null;
  const p = obj(payload);
  const repo = projectOf(payload);
  const status = deployStatus(String(p.status ?? ""));
  // The payload carries only a short SHA; the full one is the end of the commit's address.
  const sha = /\/commit\/([0-9a-f]{40})$/i.exec(str(p.commit_url) ?? "")?.[1]?.toLowerCase();
  if (!repo || !status || !sha) return null;
  return {
    repo: repo.toLowerCase(),
    sha,
    environment: (str(p.environment) ?? "production").slice(0, 100),
    status,
    url: safeUrl(p.environment_external_url),
    logUrl: safeUrl(p.deployable_url),
    description: null,
    externalId: p.deployment_id === undefined || p.deployment_id === null ? null : `gitlab:${String(p.deployment_id)}`,
    pr: null,
  };
}

/** What Gustwork needs a project's webhook to send. `note_events` covers comments on issues and on merge requests alike. */
const HOOK_EVENTS = { push_events: true, merge_requests_events: true, issues_events: true, note_events: true, deployment_events: true } as const;

/**
 * Makes sure `repo` has a webhook to `url` with `secret` and the events Gustwork reads.
 * Needs the Maintainer role. Returns whether it added or updated it.
 */
export async function ensureWebhook(client: GitLabClient, repo: string, url: string, secret: string): Promise<"created" | "updated"> {
  const base = `/projects/${projectId(repo)}/hooks`;
  const hooks = await client.all<{ id: number; url: string }>(repo, `${base}?per_page=100`, 3);
  const existing = hooks.find((h) => h.url === url);
  const body = { url, token: secret, enable_ssl_verification: url.startsWith("https:"), name: "Gustwork", ...HOOK_EVENTS };
  // GitLab never returns a hook's token, so there is no telling whether it still matches: write it again.
  if (existing) await client.json(repo, "PUT", `${base}/${existing.id}`, body);
  else await client.json(repo, "POST", base, body);
  return existing ? "updated" : "created";
}
