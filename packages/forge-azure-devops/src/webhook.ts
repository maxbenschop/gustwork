import { createHash, timingSafeEqual } from "node:crypto";
import { commandForLabels, isRepoPath, parseCommand, parseFixCommand, safeUrl, type CodeIndexJob, type FixTrigger, type IssueTrigger, type PullRequestEvent } from "@gustwork/core";
import { projectApi, repoApi, type AzureDevOpsClient } from "./client";

/*
 * Azure DevOps service hooks, turned into the same host-neutral events GitHub's and GitLab's
 * webhooks are (docs/code-hosts.md). Azure DevOps doesn't sign deliveries: each subscription
 * Gustwork makes sends basic authentication with a secret password, checked here first.
 */

/** The user name Gustwork's subscriptions send with the secret. */
export const WEBHOOK_USER = "gustwork";

/** Checks the delivery's `Authorization: Basic` password against the webhook secret, without leaking how much of it matched. */
export function verifyWebhookAuth(secret: string, header: string | null | undefined): boolean {
  if (!secret || !header) return false;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!m) return false;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return decoded.includes(":") && timingSafeEqual(digest(password), digest(secret));
}

const SHA = /^[0-9a-f]{40,64}$/i;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const branch = (ref: unknown) => (typeof ref === "string" && ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null);

/** The event a delivery is: `git.pullrequest.created`, `workitem.commented`... */
export const eventType = (payload: unknown): string => String(obj(payload).eventType ?? "");

/**
 * Where a repository lives, from its clone address (`https://acme@dev.azure.com/acme/Payments/_git/api`,
 * or `https://ado.acme.com/tfs/DefaultCollection/Payments/_git/api` on a server): the server's
 * address and "organization/project/repository". Null for names Gustwork can't use as they are.
 */
export function repoFromRemote(remote: unknown): { web: string; repo: string } | null {
  const url = safeUrl(remote);
  if (!url) return null;
  const { origin, parts } = located(new URL(url));
  const git = parts.indexOf("_git");
  if (git < 2 || git + 1 >= parts.length) return null;
  const repo = `${parts[git - 2]}/${parts[git - 1]}/${parts[git + 1]}`;
  if (!isRepoPath("azure-devops", repo)) return null;
  return { web: serverOf(origin, parts.slice(0, git - 2)), repo };
}

/**
 * An address's origin and decoded path segments, with the organization where a dev.azure.com
 * address has it. Organizations that never moved off their old addresses send
 * `https://fabrikam.visualstudio.com[/DefaultCollection]/...`: the organization is the host's
 * first label there, and those organizations are served at https://dev.azure.com/fabrikam too.
 */
function located(u: URL): { origin: string; parts: string[] } {
  const parts = u.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  const legacy = /^([^.]+)\.visualstudio\.com$/i.exec(u.hostname);
  if (!legacy) return { origin: `${u.protocol}//${u.host}`, parts };
  return { origin: "https://dev.azure.com", parts: [legacy[1]!, ...(parts[0]?.toLowerCase() === "defaultcollection" ? parts.slice(1) : parts)] };
}

/** The server's address: its origin and the path segments before the organization (a server's virtual directory). */
const serverOf = (origin: string, prefix: string[]) => `${origin}${prefix.map((p) => `/${encodeURIComponent(p)}`).join("")}`;

/** The repository a pull request or push delivery is about. */
function repoOf(resource: Record<string, unknown>) {
  return repoFromRemote(obj(resource.repository).remoteUrl);
}

/**
 * Identities that are not people: Azure Pipelines' build service, and service principals and
 * managed identities (Gustwork itself, when it signs in with one).
 */
function isBot(identity: Record<string, unknown>): boolean {
  const unique = String(identity.uniqueName ?? "");
  const display = String(identity.displayName ?? "");
  const descriptor = String(identity.descriptor ?? "");
  return /^(aadsp|svc|s2s)\./i.test(descriptor) || /^Build\\/.test(unique) || / Build Service \(/.test(display) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(unique);
}

/**
 * A pull request event that may call for a review: `git.pullrequest.created`, or
 * `git.pullrequest.updated` while it is active (a push, leaving draft, a reviewer's vote...).
 * Azure DevOps doesn't say which update it was, nor the head before a push: every update is
 * "synchronize", and the web app skips a head that is already reviewed.
 */
export function parsePullRequestEvent(payload: unknown): PullRequestEvent | null {
  const type = eventType(payload);
  if (type !== "git.pullrequest.created" && type !== "git.pullrequest.updated") return null;
  const pr = obj(obj(payload).resource);
  const at = repoOf(pr);
  const headSha = str(obj(pr.lastMergeSourceCommit).commitId);
  const head = branch(pr.sourceRefName);
  const base = branch(pr.targetRefName);
  if (!at || !positive(pr.pullRequestId) || pr.status !== "active" || !headSha || !SHA.test(headSha) || !head || !base) return null;
  return {
    action: type === "git.pullrequest.created" ? "opened" : "synchronize",
    repo: at.repo,
    number: pr.pullRequestId,
    draft: pr.isDraft === true,
    baseRef: base,
    headRef: head,
    headSha: headSha.toLowerCase(),
    fromFork: Boolean(pr.forkSource),
    authorIsBot: isBot(obj(pr.createdBy)),
  };
}

export interface CompletedPullRequest {
  /** "organization/project/repository", lower case. */
  repo: string;
  number: number;
  url: string;
  mergeSha: string;
  mergedAt: Date;
}

/** A `git.pullrequest.updated` delivery for a completed pull request, or null. */
export function parseCompletedPullRequest(payload: unknown): CompletedPullRequest | null {
  if (eventType(payload) !== "git.pullrequest.updated") return null;
  const pr = obj(obj(payload).resource);
  const at = repoOf(pr);
  const sha = str(obj(pr.lastMergeCommit).commitId)?.toLowerCase();
  if (pr.status !== "completed" || !at || !positive(pr.pullRequestId) || !sha || !SHA.test(sha)) return null;
  const [org, project, name] = at.repo.split("/").map(encodeURIComponent);
  const closed = Date.parse(str(pr.closedDate) ?? "");
  return { repo: at.repo.toLowerCase(), number: pr.pullRequestId, url: `${at.web}/${org}/${project}/_git/${name}/pullrequest/${pr.pullRequestId}`, mergeSha: sha, mergedAt: new Date(Number.isNaN(closed) ? Date.now() : closed) };
}

/** A `git.push` that moved a repository's default branch re-indexes it for code search. Null for other pushes and deletions. */
export function parseCodeIndexEvent(payload: unknown): CodeIndexJob | null {
  if (eventType(payload) !== "git.push") return null;
  const push = obj(obj(payload).resource);
  const at = repoOf(push);
  const defaultBranch = str(obj(push.repository).defaultBranch);
  const updates = Array.isArray(push.refUpdates) ? push.refUpdates.map(obj) : [];
  if (!at || !defaultBranch) return null;
  return updates.some((u) => u.name === defaultBranch && typeof u.newObjectId === "string" && !/^0+$/.test(u.newObjectId)) ? { repo: at.repo } : null;
}

/** Closed states of Azure Boards' process templates: work doesn't start from these. */
const DONE = new Set(["closed", "done", "removed", "resolved", "completed", "cut"]);

/** Tags as Azure Boards stores them: "gustwork; backend". */
const tags = (v: unknown) =>
  String(v ?? "")
    .split(";")
    .map((t) => t.trim())
    .filter(Boolean);

/** Work item text is HTML: the agent gets it as plain text. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type AzureIssueTrigger =
  | {
      /** `trigger.issue.repo` is the project ("organization/project"); the caller replaces it with the workspace's repository. */
      trigger: IssueTrigger;
      /** "organization/project" */
      project: string;
      /**
       * A service hook can't vouch for whoever caused it: the work item's revision whose author
       * must be checked (`mayStartWork`) before anything starts.
       */
      check: { workItem: number; rev: number };
    }
  | { ignored: string };

/**
 * Service hooks that start work from an Azure Boards work item, like issues on GitHub:
 *
 * - a work item created with, or given, the `gustwork` tag starts a plan session;
 * - the `gustwork:flaky` tag starts the flaky-test fixer;
 * - a comment `/gustwork plan`, `/gustwork implement` or `/gustwork fix-flaky` does the same.
 *
 * Anyone who can edit a work item (a Stakeholder too) can tag it and comment on it, so every
 * one of these carries `check`.
 */
export function parseIssueTrigger(payload: unknown): AzureIssueTrigger {
  const type = eventType(payload);
  const resource = obj(obj(payload).resource);
  if (type !== "workitem.created" && type !== "workitem.updated" && type !== "workitem.commented") return { ignored: `event ${type || "unknown"}` };
  // An update carries what changed, and the whole work item under `revision`.
  const item = type === "workitem.updated" ? obj(resource.revision) : resource;
  const fields = obj(item.fields);
  const id = type === "workitem.updated" ? resource.workItemId : resource.id;
  const rev = item.rev ?? resource.rev;
  if (!positive(id) || !positive(rev)) return { ignored: "not a work item event" };
  const where = workItemHome(str(resource.url) ?? str(item.url), str(fields["System.TeamProject"]));
  if (!where) return { ignored: "no project" };
  if (DONE.has(String(fields["System.State"] ?? "").toLowerCase())) return { ignored: "the work item is closed" };
  const sender = identityName(fields["System.ChangedBy"]);
  const issue = {
    tracker: "azure-devops" as const,
    repo: where.project,
    number: id,
    url: `${where.web}/${where.project.split("/").map(encodeURIComponent).join("/")}/_workitems/edit/${id}`,
    title: str(fields["System.Title"]) ?? "",
    body: htmlToText(str(fields["System.Description"]) ?? str(fields["Microsoft.VSTS.TCM.ReproSteps"]) ?? ""),
  };
  const check = { workItem: id, rev };

  if (type === "workitem.commented") {
    const parsed = parseCommand(htmlToText(str(fields["System.History"]) ?? ""));
    if (!parsed) return { ignored: "no /gustwork command" };
    return { trigger: { ...parsed, issue, sender }, project: where.project, check };
  }
  let added: string[];
  if (type === "workitem.created") added = tags(fields["System.Tags"]);
  else {
    const change = obj(obj(resource.fields)["System.Tags"]);
    const before = new Set(tags(change.oldValue).map((t) => t.toLowerCase()));
    added = tags(change.newValue).filter((t) => !before.has(t.toLowerCase()));
  }
  const command = commandForLabels(added.map((t) => t.toLowerCase()));
  if (!command) return { ignored: added.length ? `tag "${added.join('", "').slice(0, 200)}"` : "no tag added" };
  return { trigger: { command, issue, sender, instructions: "" }, project: where.project, check };
}

/** "Priya Patel <priya@acme.com>" in a payload, or an identity object: the name people know. */
function identityName(v: unknown): string {
  if (typeof v === "string") return v.replace(/\s*<[^>]*>\s*$/, "").slice(0, 100);
  const o = obj(v);
  return String(o.displayName ?? o.uniqueName ?? "").slice(0, 100);
}

/**
 * The server and "organization/project" of a work item: the organization from its REST address
 * (`https://dev.azure.com/acme/_apis/wit/workItems/5`), the project from its fields.
 */
function workItemHome(url: string | null, project: string | null): { web: string; project: string } | null {
  if (!url || !project) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const { origin, parts } = located(u);
  let at = parts.indexOf("_apis") - 1;
  // A project-scoped address has the project (its name or id) between them: /acme/Payments/_apis/...
  if (at >= 1 && (parts[at]!.toLowerCase() === project.toLowerCase() || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parts[at]!))) at--;
  if (at < 0) return null;
  const org = parts[at]!;
  if (!isRepoPath("azure-devops", `${org}/${project}/x`)) return null;
  return { web: serverOf(origin, parts.slice(0, at)), project: `${org}/${project}` };
}

/**
 * Groups whose members may start work: the people who can push to the project's repositories.
 * Azure Boards' Stakeholders and Readers can tag and comment, but are in neither.
 */
const STARTERS = ["Contributors", "Project Administrators"];

const sid = (d: unknown) => {
  const s = typeof d === "string" ? d : String(obj(d).identifier ?? obj(d).Identifier ?? "");
  return s.slice(s.indexOf(";") + 1).toLowerCase();
};

/**
 * Whether the identity `id` is an active member, directly or through other groups, of the
 * project's Contributors or Project Administrators. Never Gustwork's own identity. Throws when
 * Azure DevOps won't say: the callers answer no.
 */
async function isStarter(client: AzureDevOpsClient, org: string, project: string, id: string | null | undefined): Promise<boolean> {
  if (!id || id === (await client.identity()).id) return false;
  const base = client.identityBase(org);
  const person = (await client.json("", "GET", `${base}/_apis/identities?${new URLSearchParams({ identityIds: id, queryMembership: "Expanded", "api-version": "7.1" })}`)) as { value?: { isActive?: boolean; memberOf?: unknown[] }[] };
  const who = person.value?.[0];
  if (!who || who.isActive === false) return false;
  const groups = new Set((who.memberOf ?? []).map(sid));
  for (const group of STARTERS) {
    const found = (await client.json("", "GET", `${base}/_apis/identities?${new URLSearchParams({ searchFilter: "General", filterValue: `[${project}]\\${group}`, queryMembership: "None", "api-version": "7.1" })}`)) as { value?: { descriptor?: unknown }[] };
    if ((found.value ?? []).some((g) => groups.has(sid(g.descriptor)))) return true;
  }
  return false;
}

/**
 * Whether the person who made revision `rev` of a work item may start work: an active member,
 * directly or through other groups, of the project's Contributors or Project Administrators.
 * Read from Azure DevOps itself, never from the delivery. Never Gustwork's own identity.
 */
export async function mayStartWork(client: AzureDevOpsClient, project: string, check: { workItem: number; rev: number }): Promise<boolean> {
  const [org = "", name = ""] = project.split("/");
  const at = `${project}/x`;
  try {
    const revision = (await client.json(at, "GET", `${projectApi(at)}/wit/workItems/${check.workItem}/revisions/${check.rev}`)) as { fields?: Record<string, unknown> };
    const who = obj(revision.fields?.["System.ChangedBy"]);
    return await isStarter(client, org, name, str(who.id)?.toLowerCase());
  } catch {
    return false;
  }
}

/** The service hook event for a comment on a pull request. */
export const PULL_REQUEST_COMMENT_EVENT = "ms.vss-code.git-pullrequest-comment-event";

/** What `mayFix` reads back from Azure DevOps: the comment a `/gustwork fix` delivery was about. */
export interface FixCheck {
  pr: number;
  thread: number;
  comment: number;
}

const threadOf = (href: unknown) => {
  const m = /\/threads\/(\d{1,15})(?:\/|\?|$)/i.exec(typeof href === "string" ? href : "");
  return m ? Number(m[1]) : null;
};

/**
 * A `/gustwork fix` comment on a pull request (#180), in a thread of its own or as a reply in
 * one. The delivery can't vouch for whoever wrote it: the route asks `mayFix` about `check`
 * before anything starts.
 */
export function parseFixTrigger(payload: unknown): { trigger: FixTrigger; check: FixCheck } | { ignored: string } {
  const type = eventType(payload);
  if (type !== PULL_REQUEST_COMMENT_EVENT) return { ignored: `event ${type || "unknown"}` };
  const resource = obj(obj(payload).resource);
  const comment = obj(resource.comment);
  const pr = obj(resource.pullRequest);
  const at = repoOf(pr);
  const links = obj(comment._links);
  const thread = threadOf(obj(links.threads).href) ?? threadOf(obj(links.self).href);
  if (!at || !positive(pr.pullRequestId) || !positive(comment.id) || !positive(thread)) return { ignored: "not a pull request comment" };
  if (comment.isDeleted === true) return { ignored: "a deleted comment" };
  if (comment.commentType !== undefined && comment.commentType !== "text" && comment.commentType !== 1) return { ignored: "not a person's comment" };
  const author = obj(comment.author);
  // Gustwork itself, when it signs in as a service principal or a managed identity; `mayFix` refuses its identity whatever it is.
  if (isBot(author)) return { ignored: "comment by a bot" };
  const parsed = parseFixCommand(str(comment.content) ?? "");
  if (!parsed) return { ignored: "no /gustwork fix command" };
  if (pr.status !== "active") return { ignored: "the pull request is closed" };
  const sender = identityName(author);
  if (!sender) return { ignored: "the comment names no user" };
  return { trigger: { repo: at.repo, pr: pr.pullRequestId, sender, instructions: parsed.instructions, comment: { id: String(comment.id), thread: String(thread) } }, check: { pr: pr.pullRequestId, thread, comment: comment.id } };
}

/**
 * Whether the person behind a `/gustwork fix` comment may push to the repository: the bar for
 * having an agent push commits to a pull request. The comment is read again from Azure DevOps,
 * so its author comes from there and never from the delivery; they must be an active member of
 * the project's Contributors or Project Administrators (as `mayStartWork`). Never Gustwork's
 * own identity. When Azure DevOps won't say, the answer is no.
 */
export async function mayFix(client: AzureDevOpsClient, repo: string, check: FixCheck): Promise<boolean> {
  const [org = "", project = ""] = repo.split("/");
  if (![check.pr, check.thread, check.comment].every(positive)) return false;
  try {
    const comment = obj(await client.json(repo, "GET", `${repoApi(repo)}/pullrequests/${check.pr}/threads/${check.thread}/comments/${check.comment}`));
    // The command has to be there still: a comment edited or deleted since the delivery asks for nothing.
    if (comment.isDeleted === true || !parseFixCommand(str(comment.content) ?? "")) return false;
    return await isStarter(client, org, project, str(obj(comment.author).id)?.toLowerCase());
  } catch {
    return false;
  }
}

/** The service hook events Gustwork subscribes to, per repository or per project. */
export const HOOK_EVENTS = [
  { eventType: "git.pullrequest.created", scope: "repository" },
  { eventType: "git.pullrequest.updated", scope: "repository" },
  { eventType: "git.push", scope: "repository" },
  // A comment on a pull request, for `/gustwork fix`. Its payload (the comment and its pull request) is resource version 2.0.
  { eventType: PULL_REQUEST_COMMENT_EVENT, scope: "repository", resourceVersion: "2.0" },
  { eventType: "workitem.created", scope: "project" },
  // Only when the tags change: every other edit would be a delivery for nothing.
  { eventType: "workitem.updated", scope: "project", inputs: { changedFields: "System.Tags" } },
  { eventType: "workitem.commented", scope: "project" },
] as const;

interface Subscription {
  id: string;
  eventType: string;
  publisherInputs?: Record<string, string>;
  consumerInputs?: Record<string, string>;
}

/**
 * Makes sure `repo` and its project have Gustwork's service hook subscriptions, to `url` with
 * `secret` as the basic authentication password. Needs "Edit subscriptions" on the project
 * (Project Administrators have it). Returns how many it added and updated.
 */
export async function ensureWebhooks(client: AzureDevOpsClient, repo: string, url: string, secret: string): Promise<{ created: number; updated: number }> {
  const [org = ""] = repo.split("/");
  const r = (await client.json(repo, "GET", repoApi(repo))) as { id: string; project: { id: string } };
  const base = `/${encodeURIComponent(org)}/_apis/hooks/subscriptions`;
  const existing = await client.list<Subscription>(repo, `${base}?publisherId=tfs&consumerId=webHooks&consumerActionId=httpRequest`, 3);
  const out = { created: 0, updated: 0 };
  for (const e of HOOK_EVENTS) {
    const publisherInputs: Record<string, string> = { projectId: r.project.id, ...(e.scope === "repository" ? { repository: r.id } : {}), ...("inputs" in e ? e.inputs : {}) };
    const body = {
      publisherId: "tfs",
      eventType: e.eventType,
      resourceVersion: "resourceVersion" in e ? e.resourceVersion : "1.0",
      consumerId: "webHooks",
      consumerActionId: "httpRequest",
      publisherInputs,
      consumerInputs: { url, basicAuthUsername: WEBHOOK_USER, basicAuthPassword: secret, resourceDetailsToSend: "all", messagesToSend: "none", detailedMessagesToSend: "none" },
    };
    const same = existing.find(
      (s) =>
        s.eventType === e.eventType &&
        s.consumerInputs?.url === url &&
        s.publisherInputs?.projectId?.toLowerCase() === r.project.id.toLowerCase() &&
        (e.scope === "project" || s.publisherInputs?.repository?.toLowerCase() === r.id.toLowerCase()),
    );
    // Azure DevOps never returns the password, so there is no telling whether it still matches: write it again.
    if (same) {
      await client.json(repo, "PUT", `${base}/${encodeURIComponent(same.id)}`, body);
      out.updated++;
    } else {
      await client.json(repo, "POST", base, body);
      out.created++;
    }
  }
  return out;
}
