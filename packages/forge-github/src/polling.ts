/**
 * When GitHub can't deliver webhooks (an install on localhost or a private network, HALL-148),
 * Gustwork asks GitHub instead: every few minutes it lists what changed in each workspace
 * repository and turns it into the deliveries the webhook route would have received, so the same
 * handlers run. This module holds the parts that don't touch the database: what each feature needs,
 * the keys deliveries are remembered by, and reading one repository's changes.
 */
import { CODE_INDEX_SWEEP_MINUTES, commandForLabel, parseCommand, parseFixCommand } from "@gustwork/core";

/** How GitHub's events reach this install: webhooks, Gustwork polling GitHub, or neither. */
export type DeliveryMode = "webhooks" | "polling" | "none";

/** What each feature that GitHub's events start does without webhooks. */
type WithoutWebhooks = "polled" | "swept" | "off";

export interface WebhookFeature {
  id: "reviews" | "labels" | "comments" | "code-search" | "deploys";
  /** Sentence case, as the setup and System pages list it. */
  name: string;
  /** The App events it needs (APP_EVENTS). */
  events: readonly string[];
  withoutWebhooks: WithoutWebhooks;
}

/** Every feature that depends on GitHub telling Gustwork something happened. */
export const WEBHOOK_FEATURES: readonly WebhookFeature[] = [
  { id: "reviews", name: "Automatic reviews of pull requests", events: ["pull_request"], withoutWebhooks: "polled" },
  { id: "labels", name: "Work started from a gustwork label", events: ["issues"], withoutWebhooks: "polled" },
  { id: "comments", name: "Work started from /gustwork comments", events: ["issue_comment"], withoutWebhooks: "polled" },
  { id: "code-search", name: "Code search updates on push", events: ["push", "repository"], withoutWebhooks: "swept" },
  { id: "deploys", name: "Deploy status of merged pull requests", events: ["pull_request", "deployment_status"], withoutWebhooks: "off" },
];

/** The events polling stands in for, one listing each (`pollRepository`). */
export const POLLED_EVENTS = ["pull_request", "issues", "issue_comment"] as const;
export type PolledEvent = (typeof POLLED_EVENTS)[number];

export type FeatureState = "on" | "delayed" | "off";

export interface FeatureStatus {
  id: WebhookFeature["id"];
  name: string;
  state: FeatureState;
  /** What the page says next to it. */
  detail: string;
}

/** Why a feature is off when no webhook arrives, in the words the setup and System pages use. */
export const OFF_DETAIL = "Off: GitHub can't reach this address";

/**
 * Each feature's state, from the events GitHub's webhook delivers (`deliveredEvents`) and how often
 * Gustwork polls (null: polling is off). A feature is on when every event it needs is delivered.
 * Otherwise polling covers reviews and work started from issues, a little late; code search catches
 * up on its own sweep; deploys need `deployment_status`, which only a webhook delivers. When the
 * webhook works but the App isn't subscribed to an event, the page names the missing events.
 */
export function webhookFeatures(delivered: Iterable<string>, pollMinutes: number | null = POLL_MINUTES): FeatureStatus[] {
  const got = new Set(delivered);
  return WEBHOOK_FEATURES.map((f) => {
    const status = (state: FeatureState, detail: string): FeatureStatus => ({ id: f.id, name: f.name, state, detail });
    const missing = f.events.filter((e) => !got.has(e));
    if (!missing.length) return status("on", "On");
    if (f.withoutWebhooks === "swept") return status("delayed", `Every ${CODE_INDEX_SWEEP_MINUTES} minutes instead of on each push`);
    if (f.withoutWebhooks === "polled" && pollMinutes !== null) return status("delayed", `Checked every ${pollMinutes} minute${pollMinutes === 1 ? "" : "s"}`);
    return status("off", got.size ? `Off: the App isn't subscribed to ${missing.join(", ")}` : OFF_DETAIL);
  });
}

/** Features that don't run at all. */
export const featuresOff = (delivered: Iterable<string>, pollMinutes: number | null = POLL_MINUTES) => webhookFeatures(delivered, pollMinutes).filter((f) => f.state === "off");

/** Webhooks when every feature is on, else polling or nothing. */
export function deliveryMode(delivered: Iterable<string>, pollMinutes: number | null): DeliveryMode {
  if (webhookFeatures(delivered, pollMinutes).every((f) => f.state === "on")) return "webhooks";
  return pollMinutes === null ? "none" : "polling";
}

/** What GitHub says about the App's webhook: the events it is subscribed to, and how its latest delivery went. */
export interface AppWebhookCheck {
  subscribed: string[];
  /** Null: GitHub has no delivery on record (no webhook, not Active, or nothing happened yet). */
  last: { at: Date; ok: boolean; status: string } | null;
}

/**
 * Asks GitHub whether its webhook reaches Gustwork (HALL-148): `GET /app` for the events the App is
 * subscribed to, `GET /app/hook/deliveries` for its latest delivery. A delivery that failed (a
 * tunnel that stopped or got a new URL) means nothing arrives, whatever the App subscribes to.
 */
export async function checkAppWebhook(app: { request(method: string, path: string): Promise<unknown> }): Promise<AppWebhookCheck> {
  const subscribed = arr(obj(await app.request("GET", "/app")).events).filter((e): e is string => typeof e === "string");
  let last: AppWebhookCheck["last"] = null;
  try {
    const d = obj(arr(await app.request("GET", "/app/hook/deliveries?per_page=1"))[0]);
    const at = str(d.delivered_at);
    const code = typeof d.status_code === "number" ? d.status_code : 0;
    if (at) last = { at: new Date(at), ok: code >= 200 && code < 300, status: str(d.status) ?? String(code) };
  } catch {
    // An App with no webhook has no deliveries to list.
  }
  return { subscribed, last };
}

/** The events that reach Gustwork by webhook: the ones subscribed to, while the latest delivery succeeded. */
export function deliveredEvents(check: AppWebhookCheck | null): string[] {
  return check?.last?.ok ? [...check.subscribed] : [];
}

/** How often Gustwork polls by default: GUSTWORK_GITHUB_POLL_MINUTES overrides it, "off" turns polling off. */
export const POLL_MINUTES = 2;

/** Reads GUSTWORK_GITHUB_POLL_MINUTES: a whole number of minutes from 1 to 60, or null for "off". */
export function pollMinutes(value: string | undefined): number | null {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off" || v === "0") return null;
  const n = Number(v);
  return v && Number.isInteger(n) && n >= 1 && n <= 60 ? n : POLL_MINUTES;
}

/**
 * The key a GitHub event is remembered by when the same event can arrive both by webhook and by
 * polling (lib/webhook-deliveries.ts): a new comment by its id, an added label by the issue, the
 * label and when it was added. Null for everything else, which keeps the delivery id.
 *
 * The label key relies on GitHub stamping the issue's `updated_at` with the time the label was
 * added, as the issue events API reports it. If it ever doesn't, the two keys differ and only the
 * handlers' own checks stand between a label and a second plan.
 */
export function githubEventKey(event: string, payload: unknown): string | null {
  const p = obj(payload);
  const repo = str(obj(p.repository).full_name)?.toLowerCase();
  if (!repo) return null;
  if (event === "issue_comment" && p.action === "created") {
    const id = obj(p.comment).id;
    return typeof id === "number" && Number.isSafeInteger(id) ? `github:comment:${id}` : null;
  }
  if (event === "issues" && p.action === "labeled") {
    const issue = obj(p.issue);
    const label = str(obj(p.label).name)?.trim().toLowerCase();
    const at = str(issue.updated_at);
    if (typeof issue.number !== "number" || !label || !at) return null;
    return `github:label:${repo}#${issue.number}:${label}@${new Date(at).toISOString()}`;
  }
  return null;
}

/** A delivery Gustwork made up from what GitHub listed: the same `event` and payload shape a webhook sends. */
export interface PolledDelivery {
  key: string;
  event: "pull_request" | "issues" | "issue_comment";
  payload: Record<string, unknown>;
  /** When it happened on GitHub. */
  at: Date;
}

/** A GET against GitHub's REST API, with the installation token already applied: `path` starts with /repos/. */
export type GitHubGet = (path: string) => Promise<unknown>;

/** How far back each poll looks past the last one, for clock skew and GitHub's own lag. Repeats are deduplicated by key. */
export const POLL_OVERLAP_MS = 60_000;

const PAGES = 5;

/**
 * Everything that happened in `repo` since `since` that a webhook would have started work from,
 * oldest first: pull requests opened, pushed to or marked ready, `gustwork` and `gustwork:flaky` labels
 * added, and new comments that hold a `/gustwork` command. Keys repeat for the same event, so polling an
 * overlapping window, or a webhook delivering the same comment or label, handles it once.
 */
export async function pollRepository(get: GitHubGet, repo: string, since: Date, opts: { events?: Iterable<PolledEvent> } = {}): Promise<PolledDeliveries> {
  const want = new Set<string>(opts.events ?? POLLED_EVENTS);
  const out: PolledDelivery[] = [];
  let readUntil: Date | undefined;
  const repository = { full_name: repo };
  const base = `/repos/${repo}`;
  const after = (at: unknown) => typeof at === "string" && new Date(at).getTime() >= since.getTime();

  // Pull requests: newest change first, so stop at the first one older than `since`.
  pulls: for (let page = 1; want.has("pull_request") && page <= PAGES; page++) {
    const list = arr(await get(`${base}/pulls?state=open&sort=updated&direction=desc&per_page=100&page=${page}`));
    for (const raw of list) {
      const pr = obj(raw);
      if (!after(pr.updated_at)) break pulls;
      const sha = str(obj(pr.head).sha);
      if (typeof pr.number !== "number" || !sha) continue;
      // The webhook route reviews a pull request once per commit: a new comment or label on it changes nothing.
      // A draft marked ready does, on the same commit: it was skipped as a draft (gustwork#385).
      out.push({
        key: `github:poll:pull_request:${repo.toLowerCase()}#${pr.number}@${sha}:${pr.draft === true ? "draft" : "ready"}`,
        event: "pull_request",
        payload: { action: after(pr.created_at) ? "opened" : "synchronize", pull_request: pr, repository },
        at: new Date(String(pr.updated_at)),
      });
    }
    if (list.length < 100) break;
  }

  // Labels: the issue events API lists the newest first and takes no `since`.
  events: for (let page = 1; want.has("issues") && page <= PAGES; page++) {
    const list = arr(await get(`${base}/issues/events?per_page=100&page=${page}`));
    for (const raw of list) {
      const e = obj(raw);
      if (!after(e.created_at)) break events;
      if (e.event !== "labeled" || !commandForLabel(str(obj(e.label).name) ?? "")) continue;
      const issue = obj(e.issue);
      if (typeof issue.number !== "number" || issue.pull_request) continue;
      // `updated_at` is when the label was added, as a webhook's issue says (githubEventKey).
      const payload = { action: "labeled", label: e.label, issue: { ...issue, updated_at: e.created_at }, repository, sender: e.actor };
      const key = githubEventKey("issues", payload);
      if (key) out.push({ key, event: "issues", payload, at: new Date(String(e.created_at)) });
    }
    if (list.length < 100) break;
  }

  // Comments on issues and pull requests, by when they were last changed; only new ones count, as on a webhook.
  const query = `since=${encodeURIComponent(new Date(since).toISOString())}&sort=updated&direction=asc&per_page=100`;
  for (let page = 1; want.has("issue_comment") && page <= PAGES; page++) {
    const list = arr(await get(`${base}/issues/comments?${query}&page=${page}`));
    // Oldest first: when the last page allowed is full, the newest comments are still unread, so the
    // next pass must start from the last one read rather than from now.
    if (page === PAGES && list.length === 100) readUntil = new Date(String(obj(list[list.length - 1]).updated_at));
    for (const raw of list) {
      const c = obj(raw);
      if (!after(c.created_at)) continue;
      const body = str(c.body) ?? "";
      if (!parseCommand(body) && !parseFixCommand(body)) continue;
      const number = Number(/\/issues\/(\d+)$/.exec(str(c.issue_url) ?? "")?.[1]);
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      // Only for a command: the comment alone doesn't say whether it is on an issue or a pull request.
      const issue = obj(await get(`${base}/issues/${number}`));
      const payload = { action: "created", comment: c, issue, repository, sender: c.user };
      const key = githubEventKey("issue_comment", payload);
      if (key) out.push({ key, event: "issue_comment", payload, at: new Date(String(c.created_at)) });
    }
    if (list.length < 100) break;
  }

  const got = uniqueDeliveries(out.sort((a, b) => a.at.getTime() - b.at.getTime()));
  return readUntil && !Number.isNaN(readUntil.getTime()) ? Object.assign(got, { readUntil }) : got;
}

/** What one repository's poll found, oldest first. `readUntil`: a listing was cut off, and the next pass must start there, not at now. */
export type PolledDeliveries = PolledDelivery[] & { readUntil?: Date };

/** Deliveries with a key seen before in the same list dropped: a comment can be listed twice across pages while it is edited. */
export function uniqueDeliveries(deliveries: readonly PolledDelivery[]): PolledDelivery[] {
  const seen = new Set<string>();
  return deliveries.filter((d) => !seen.has(d.key) && seen.add(d.key));
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
