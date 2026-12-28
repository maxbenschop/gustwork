import { createHmac, timingSafeEqual } from "node:crypto";
import { commandForLabels, parseCommand, type IssueCommand, type IssueRef, type IssueTracker } from "@gustwork/core";
import { adfToText, markdownToAdf } from "./adf";
import { ticket, type TicketIssue } from "./linear";

/*
 * Jira Cloud (docs/issue-trackers.md). Gustwork calls the REST API v3 on
 * GUSTWORK_JIRA_URL as the Atlassian account GUSTWORK_JIRA_EMAIL with the API token
 * GUSTWORK_JIRA_API_TOKEN, and receives an admin webhook signed with
 * GUSTWORK_JIRA_WEBHOOK_SECRET.
 */

export interface JiraConfig {
  /** "https://acme.atlassian.net" */
  url: string;
  email: string;
  apiToken: string;
  webhookSecret: string;
}

/** Jira's settings from the environment, or null when Jira isn't connected. */
export function jiraConfig(env: Record<string, string | undefined> = process.env): JiraConfig | null {
  const url = env.GUSTWORK_JIRA_URL?.trim().replace(/\/+$/, "");
  const email = env.GUSTWORK_JIRA_EMAIL?.trim();
  const apiToken = env.GUSTWORK_JIRA_API_TOKEN?.trim();
  const webhookSecret = env.GUSTWORK_JIRA_WEBHOOK_SECRET?.trim();
  if (!url || !email || !apiToken || !webhookSecret || !/^https:\/\//.test(url)) return null;
  return { url, email, apiToken, webhookSecret };
}

export interface JiraTrackerOptions {
  url: string;
  email: string;
  apiToken: string;
  fetch?: typeof fetch;
}

interface JiraTransition {
  id: string;
  name: string;
  to: { name: string };
}

export class JiraTracker implements IssueTracker {
  private base: string;
  private site: string;
  private fetchImpl: typeof fetch;
  private self?: Promise<string>;

  constructor(private opts: JiraTrackerOptions) {
    this.site = opts.url.replace(/\/+$/, "");
    this.base = `${this.site}/rest/api/3`;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** The issue as it reads now, by id or key. Jira follows a moved issue to its new key. */
  async getIssue(idOrKey: string): Promise<TicketIssue> {
    const issue = (await this.call("GET", `/issue/${encodeURIComponent(idOrKey)}?fields=summary,description,project`)) as {
      id: string;
      key: string;
      fields: { summary?: string; description?: unknown; project?: { key?: string } };
    };
    return {
      ref: { tracker: "jira", key: issue.key, id: issue.id, project: (issue.fields.project?.key ?? issue.key.split("-")[0]!).toUpperCase(), url: `${this.site}/browse/${issue.key}` },
      title: issue.fields.summary ?? "",
      body: adfToText(issue.fields.description),
    };
  }

  /** The account Gustwork acts as: its own changes never start work. */
  selfId(): Promise<string> {
    this.self ??= this.call("GET", "/myself").then((me) => (me as { accountId: string }).accountId);
    this.self.catch(() => (this.self = undefined));
    return this.self;
  }

  async comment(issue: IssueRef, body: string) {
    await this.call("POST", `/issue/${encodeURIComponent(ticket(issue, "jira").id)}/comment`, { body: markdownToAdf(body) });
  }

  /** A remote link; `globalId` makes linking the same URL twice update it rather than add a second. */
  async link(issue: IssueRef, url: string, title: string) {
    await this.call("POST", `/issue/${encodeURIComponent(ticket(issue, "jira").id)}/remotelink`, { globalId: url, object: { url, title } });
  }

  /** Takes the transition into the status with this name (or the transition with this name). */
  async setStatus(issue: IssueRef, state: string) {
    const id = encodeURIComponent(ticket(issue, "jira").id);
    const current = (await this.call("GET", `/issue/${id}?fields=status`)) as { fields?: { status?: { name?: string } } };
    if (current.fields?.status?.name?.trim().toLowerCase() === state.trim().toLowerCase()) return;
    const { transitions } = (await this.call("GET", `/issue/${id}/transitions`)) as { transitions: JiraTransition[] };
    const t = pickTransition(transitions, state);
    if (!t) throw new Error(`no transition to "${state}" from the issue's current status`);
    await this.call("POST", `/issue/${id}/transitions`, { transition: { id: t.id } });
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: {
        accept: "application/json",
        authorization: `Basic ${Buffer.from(`${this.opts.email}:${this.opts.apiToken}`).toString("base64")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Jira ${method} ${path.split("?")[0]} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }
}

/** The transition into the named status, or else the transition with that name. */
export function pickTransition(transitions: JiraTransition[], state: string): JiraTransition | undefined {
  const name = state.trim().toLowerCase();
  return transitions.find((t) => t.to.name.toLowerCase() === name) ?? transitions.find((t) => t.name.toLowerCase() === name);
}

// ── Webhooks ───────────────────────────────────────────────────────────────

/** A Jira admin webhook with a secret signs the raw body: `X-Hub-Signature: sha256=<hex>`. */
export function verifyJiraSignature(secret: string, rawBody: Buffer | string, header: string | null | undefined): boolean {
  if (!header || !secret) return false;
  const [method, signature] = header.trim().split("=", 2);
  if (method?.toLowerCase() !== "sha256" || !signature) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signature.toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Deliveries older than this are refused, so a captured one can't be replayed later. */
export const JIRA_MAX_AGE_MS = 5 * 60_000;

/** What a Jira webhook asks for, before the issue is fetched. */
export interface JiraTrigger {
  issueId: string;
  command: IssueCommand;
  instructions: string;
  sender: string;
  senderId: string;
}

interface JiraUser {
  accountId?: string;
  displayName?: string;
  /** "atlassian" for people with an Atlassian account; "app" for apps; "customer" for service desk customers. */
  accountType?: string;
}

interface JiraWebhook {
  webhookEvent?: string;
  timestamp?: number;
  user?: JiraUser;
  issue?: { id?: string; key?: string; fields?: { labels?: string[] } };
  changelog?: { items?: { field?: string; fromString?: string | null; toString?: string | null }[] };
  comment?: { body?: unknown; author?: JiraUser };
}

const words = (s: string | null | undefined) => (s ?? "").split(/\s+/).filter(Boolean);

/**
 * Turns a Jira webhook into work to start, or explains why it is ignored: the
 * `gustwork` / `gustwork:flaky` label added to an issue (or set when it was
 * created), or a `/gustwork …` comment. Only people with an Atlassian account
 * start work: not apps, not service desk customers, and never the account
 * Gustwork acts as (`selfId`).
 */
export function parseJiraWebhook(payload: unknown, ctx: { now: number; selfId?: string }): { trigger: JiraTrigger } | { ignored: string } {
  const p = (payload ?? {}) as JiraWebhook;
  if (typeof p.timestamp !== "number" || Math.abs(ctx.now - p.timestamp) > JIRA_MAX_AGE_MS) return { ignored: "delivery is too old or has no timestamp" };
  const issueId = p.issue?.id;
  if (!issueId) return { ignored: "not an issue event" };
  const event = p.webhookEvent ?? "";
  const who = event === "comment_created" ? p.comment?.author : p.user;
  if (!who?.accountId || who.accountType !== "atlassian") return { ignored: "not done by a person" };
  if (ctx.selfId && who.accountId === ctx.selfId) return { ignored: "done by Gustwork" };
  const sender = { sender: who.displayName ?? "", senderId: who.accountId };

  if (event === "jira:issue_created" || event === "jira:issue_updated") {
    let added: string[];
    if (event === "jira:issue_created") added = p.issue?.fields?.labels ?? [];
    else {
      const change = p.changelog?.items?.find((i) => i.field === "labels");
      if (!change) return { ignored: "labels did not change" };
      const before = new Set(words(change.fromString));
      added = words(change.toString).filter((l) => !before.has(l));
    }
    const command = commandForLabels(added);
    if (!command) return { ignored: "no gustwork label added" };
    return { trigger: { issueId, command, instructions: "", ...sender } };
  }

  if (event === "comment_created") {
    const parsed = parseCommand(adfToText(p.comment?.body));
    if (!parsed) return { ignored: "no /gustwork command" };
    return { trigger: { issueId, ...parsed, ...sender } };
  }

  return { ignored: `event ${event || "unknown"}` };
}
