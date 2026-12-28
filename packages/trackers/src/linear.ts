import { createHmac, timingSafeEqual } from "node:crypto";
import { commandForLabels, parseCommand, type IssueCommand, type IssueRef, type IssueTracker, type TicketRef } from "@gustwork/core";

/*
 * Linear (docs/issue-trackers.md). Gustwork talks GraphQL to api.linear.app with
 * GUSTWORK_LINEAR_API_KEY, a key of the Linear member Gustwork acts as, and receives
 * a workspace webhook signed with GUSTWORK_LINEAR_WEBHOOK_SECRET.
 */

export const LINEAR_API = "https://api.linear.app";

export interface LinearConfig {
  apiKey: string;
  webhookSecret: string;
}

/** Linear's settings from the environment, or null when Linear isn't connected. */
export function linearConfig(env: Record<string, string | undefined> = process.env): LinearConfig | null {
  const apiKey = env.GUSTWORK_LINEAR_API_KEY?.trim();
  const webhookSecret = env.GUSTWORK_LINEAR_WEBHOOK_SECRET?.trim();
  return apiKey && webhookSecret ? { apiKey, webhookSecret } : null;
}

/** An issue as Gustwork needs it to start work. */
export interface TicketIssue {
  ref: TicketRef;
  title: string;
  body: string;
}

export interface LinearTrackerOptions {
  apiKey: string;
  api?: string;
  fetch?: typeof fetch;
}

interface LinearIssueNode {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  team: { key: string };
}

export class LinearTracker implements IssueTracker {
  private api: string;
  private fetchImpl: typeof fetch;
  private self?: Promise<string>;

  constructor(private opts: LinearTrackerOptions) {
    this.api = (opts.api ?? LINEAR_API).replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** The issue as it reads now. Webhook payloads only say which issue; the rest comes from here. */
  async getIssue(id: string): Promise<TicketIssue> {
    const { issue } = await this.gql<{ issue: LinearIssueNode }>(
      `query GustworkIssue($id: String!) { issue(id: $id) { id identifier title description url team { key } } }`,
      { id },
    );
    return {
      ref: { tracker: "linear", key: issue.identifier, id: issue.id, project: issue.team.key.toUpperCase(), url: issue.url },
      title: issue.title,
      body: issue.description ?? "",
    };
  }

  /** The Linear user Gustwork acts as: its own changes never start work. */
  selfId(): Promise<string> {
    this.self ??= this.gql<{ viewer: { id: string } }>(`query GustworkViewer { viewer { id } }`, {}).then((d) => d.viewer.id);
    this.self.catch(() => (this.self = undefined));
    return this.self;
  }

  async comment(issue: IssueRef, body: string) {
    const r = await this.gql<{ commentCreate: { success: boolean } }>(
      `mutation GustworkComment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`,
      { issueId: ticket(issue, "linear").id, body },
    );
    if (!r.commentCreate.success) throw new Error("Linear refused the comment");
  }

  /** A Linear attachment; GitHub pull request URLs get Linear's pull request treatment. */
  async link(issue: IssueRef, url: string, title: string) {
    await this.gql(`mutation GustworkLink($issueId: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issueId, url: $url, title: $title) { success } }`, {
      issueId: ticket(issue, "linear").id,
      url,
      title,
    });
  }

  /** Moves the issue to the team's workflow state with this name. Unknown names leave it where it is. */
  async setStatus(issue: IssueRef, state: string) {
    const { issue: node } = await this.gql<{ issue: { id: string; state: { id: string }; team: { states: { nodes: { id: string; name: string }[] } } } }>(
      `query GustworkStates($id: String!) { issue(id: $id) { id state { id } team { states { nodes { id name } } } } }`,
      { id: ticket(issue, "linear").id },
    );
    const target = node.team.states.nodes.find((s) => s.name.trim().toLowerCase() === state.trim().toLowerCase());
    if (!target) throw new Error(`Linear team has no workflow state named "${state}"`);
    if (target.id === node.state.id) return;
    await this.gql(`mutation GustworkMove($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`, { id: node.id, stateId: target.id });
  }

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    // Personal API keys go as they are; OAuth access tokens as bearer tokens.
    const authorization = this.opts.apiKey.startsWith("lin_api_") ? this.opts.apiKey : `Bearer ${this.opts.apiKey}`;
    const res = await this.fetchImpl(`${this.api}/graphql`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] };
    if (!res.ok || json.errors?.length || !json.data) {
      throw new Error(`Linear API failed: ${res.status} ${json.errors?.map((e) => e.message).join("; ") ?? ""}`.trim());
    }
    return json.data;
  }
}

export function ticket(issue: IssueRef, tracker: TicketRef["tracker"]): TicketRef {
  if (issue.tracker !== tracker) throw new Error(`not a ${tracker} issue: ${issue.tracker}`);
  return issue;
}

// ── Webhooks ───────────────────────────────────────────────────────────────

/** Linear signs the raw body with the webhook's signing secret (HMAC-SHA256, hex) in `linear-signature`. */
export function verifyLinearSignature(secret: string, rawBody: Buffer | string, signature: string | null | undefined): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signature.trim().toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Deliveries older than this are refused, so a captured one can't be replayed later. */
export const LINEAR_MAX_AGE_MS = 5 * 60_000;

/** What a Linear webhook asks for, before the issue is fetched. */
export interface LinearTrigger {
  issueId: string;
  command: IssueCommand;
  instructions: string;
  sender: string;
  senderId: string;
}

interface LinearWebhook {
  action?: string;
  type?: string;
  webhookTimestamp?: number;
  actor?: { id?: string; name?: string; type?: string };
  data?: {
    id?: string;
    body?: string;
    issueId?: string;
    labels?: { id?: string; name?: string }[];
    labelIds?: string[];
    userId?: string;
    user?: { id?: string; name?: string };
    botActor?: unknown;
  };
  updatedFrom?: { labelIds?: string[] };
}

/**
 * Turns a Linear webhook into work to start, or explains why it is ignored:
 * the `gustwork` / `gustwork:flaky` label added to an issue (or set when it was
 * created), or a `/gustwork …` comment. Only people start work, never
 * integrations or apps, and never Gustwork's own Linear user (`selfId`).
 */
export function parseLinearWebhook(payload: unknown, ctx: { now: number; selfId?: string }): { trigger: LinearTrigger } | { ignored: string } {
  const p = (payload ?? {}) as LinearWebhook;
  if (typeof p.webhookTimestamp !== "number" || Math.abs(ctx.now - p.webhookTimestamp) > LINEAR_MAX_AGE_MS) return { ignored: "delivery is too old or has no timestamp" };
  const actor = p.actor;
  if (!actor?.id || (actor.type ?? "user").toLowerCase() !== "user") return { ignored: "not done by a person" };
  if (ctx.selfId && actor.id === ctx.selfId) return { ignored: "done by Gustwork" };
  const sender = { sender: actor.name ?? "", senderId: actor.id };
  const d = p.data ?? {};

  if (p.type === "Issue") {
    if (!d.id || (p.action !== "create" && p.action !== "update")) return { ignored: `Issue.${p.action}` };
    const labels = d.labels ?? [];
    let added = labels;
    if (p.action === "update") {
      if (!p.updatedFrom || !("labelIds" in p.updatedFrom)) return { ignored: "labels did not change" };
      const before = new Set(p.updatedFrom.labelIds ?? []);
      added = labels.filter((l) => l.id && !before.has(l.id));
    }
    const command = commandForLabels(added.map((l) => l.name ?? ""));
    if (!command) return { ignored: "no gustwork label added" };
    return { trigger: { issueId: d.id, command, instructions: "", ...sender } };
  }

  if (p.type === "Comment") {
    if (p.action !== "create") return { ignored: `Comment.${p.action}` };
    if (d.botActor) return { ignored: "comment by an integration" };
    const parsed = parseCommand(d.body ?? "");
    if (!parsed) return { ignored: "no /gustwork command" };
    if (!d.issueId) return { ignored: "comment is not on an issue" };
    return { trigger: { issueId: d.issueId, ...parsed, ...sender } };
  }

  return { ignored: `event ${p.type ?? "unknown"}` };
}
