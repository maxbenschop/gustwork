import { describe, expect, it, vi } from "vitest";
import {
  APP_EVENTS,
  appSettingsUrl,
  checkAppWebhook,
  deliveredEvents,
  deliveryMode,
  featuresOff,
  githubEventKey,
  parseFixTrigger,
  parseIssueTrigger,
  parsePullRequestEvent,
  pollMinutes,
  pollRepository,
  setAppWebhook,
  WEBHOOK_FEATURES,
  webhookFeatures,
  type GitHubGet,
} from "../src/index";

const SHA = "a".repeat(40);
const since = new Date("2026-12-15T10:00:00Z");
const repo = "acme/api";

const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  draft: false,
  created_at: "2026-12-15T10:01:00Z",
  updated_at: "2026-12-15T10:01:00Z",
  head: { sha: SHA, ref: "feature", repo: { full_name: repo } },
  base: { ref: "main" },
  user: { login: "ada", type: "User" },
  ...over,
});
const labelled = (over: Record<string, unknown> = {}) => ({
  id: 1,
  event: "labeled",
  created_at: "2026-12-15T10:02:00Z",
  label: { name: "gustwork" },
  actor: { login: "ada", type: "User", id: 5 },
  issue: { number: 3, title: "Slow search", body: "It is slow", html_url: "https://github.com/acme/api/issues/3", updated_at: "2026-12-15T10:05:00Z", state: "open" },
  ...over,
});
const comment = (over: Record<string, unknown> = {}) => ({
  id: 99,
  body: "/gustwork plan look at the cache",
  created_at: "2026-12-15T10:03:00Z",
  updated_at: "2026-12-15T10:03:00Z",
  issue_url: "https://api.github.com/repos/acme/api/issues/3",
  author_association: "MEMBER",
  user: { login: "ada", type: "User", id: 5 },
  ...over,
});

/** A fake GitHub answering the four listings the poller reads. */
function fakeGitHub(data: { pulls?: unknown[]; events?: unknown[]; comments?: unknown[]; issues?: Record<number, unknown> }): GitHubGet & { calls: string[] } {
  const calls: string[] = [];
  const get = (async (path: string) => {
    calls.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    const one = (list: unknown[] = []) => (page === 1 ? list : []);
    if (path.includes("/pulls?")) return one(data.pulls);
    if (path.includes("/issues/events?")) return one(data.events);
    if (path.includes("/issues/comments?")) return one(data.comments);
    const n = Number(/\/issues\/(\d+)$/.exec(path)?.[1]);
    return data.issues?.[n] ?? {};
  }) as GitHubGet & { calls: string[] };
  get.calls = calls;
  return get;
}

describe("features that need webhooks", () => {
  it("covers every event the App subscribes to", () => {
    const covered = new Set(WEBHOOK_FEATURES.flatMap((f) => f.events));
    for (const e of APP_EVENTS) expect(covered).toContain(e);
  });

  it("are all on when the webhook delivers every event", () => {
    expect(webhookFeatures(APP_EVENTS).every((f) => f.state === "on")).toBe(true);
    expect(featuresOff(APP_EVENTS)).toEqual([]);
    expect(deliveryMode(APP_EVENTS, 2)).toBe("webhooks");
  });

  it("names what is off when GitHub can't reach the install and nothing polls", () => {
    expect(featuresOff([], null).map((f) => f.name)).toEqual([
      "Automatic reviews of pull requests",
      "Work started from a gustwork label",
      "Work started from /gustwork comments",
      "Deploy status of merged pull requests",
    ]);
    expect(featuresOff([], null)[0]!.detail).toBe("Off: GitHub can't reach this address");
    expect(deliveryMode([], null)).toBe("none");
    // Code search still catches up on its sweep.
    expect(webhookFeatures([], null).find((f) => f.id === "code-search")).toMatchObject({ state: "delayed", detail: "Every 10 minutes instead of on each push" });
  });

  it("leaves only deploys off while polling", () => {
    expect(featuresOff([], 2).map((f) => f.id)).toEqual(["deploys"]);
    expect(deliveryMode([], 2)).toBe("polling");
    expect(webhookFeatures([], 2).find((f) => f.id === "reviews")).toMatchObject({ state: "delayed", detail: "Checked every 2 minutes" });
    expect(webhookFeatures([], 1).find((f) => f.id === "labels")!.detail).toBe("Checked every 1 minute");
  });

  it("is not all on when the webhook works but the App misses some events", () => {
    // Active ticked, but only pull requests subscribed: GitHub still sends installation events and pings.
    const features = webhookFeatures(["pull_request"], 2);
    expect(features.find((f) => f.id === "reviews")!.state).toBe("on");
    expect(features.find((f) => f.id === "labels")).toMatchObject({ state: "delayed", detail: "Checked every 2 minutes" });
    expect(features.find((f) => f.id === "deploys")).toMatchObject({ state: "off", detail: "Off: the App isn't subscribed to deployment_status" });
    expect(deliveryMode(["pull_request"], 2)).toBe("polling");
  });

  it("reads the polling interval", () => {
    expect(pollMinutes(undefined)).toBe(2);
    expect(pollMinutes("5")).toBe(5);
    expect(pollMinutes("off")).toBeNull();
    expect(pollMinutes("0")).toBeNull();
    expect(pollMinutes("90")).toBe(2);
    expect(pollMinutes("soon")).toBe(2);
  });
});

describe("polling a repository", () => {
  it("turns pull requests, labels and commands into deliveries the webhook parsers accept", async () => {
    const issue = { number: 3, title: "Slow search", body: "It is slow", html_url: "https://github.com/acme/api/issues/3", state: "open" };
    const got = await pollRepository(fakeGitHub({ pulls: [pull()], events: [labelled()], comments: [comment()], issues: { 3: issue } }), repo, since);
    expect(got.map((d) => d.event)).toEqual(["pull_request", "issues", "issue_comment"]);

    expect(parsePullRequestEvent(got[0]!.event, got[0]!.payload)).toMatchObject({ action: "opened", repo, number: 7, headSha: SHA, fromFork: false });
    expect(parseIssueTrigger(got[1]!.event, got[1]!.payload)).toMatchObject({ trigger: { command: "plan", issue: { repo, number: 3 }, sender: "ada", senderId: "5" } });
    expect(parseIssueTrigger(got[2]!.event, got[2]!.payload)).toMatchObject({ trigger: { command: "plan", instructions: "look at the cache" } });
  });

  it("reports a push to an older pull request as synchronize", async () => {
    const [d] = await pollRepository(fakeGitHub({ pulls: [pull({ created_at: "2026-12-14T09:00:00Z" })] }), repo, since);
    expect(parsePullRequestEvent(d!.event, d!.payload)?.action).toBe("synchronize");
  });

  it("stops at what happened before `since`, and skips what starts nothing", async () => {
    const get = fakeGitHub({
      pulls: [pull({ updated_at: "2026-12-15T09:59:00Z" })],
      events: [labelled({ label: { name: "bug" } }), labelled({ event: "unlabeled" }), labelled({ created_at: "2026-12-15T09:00:00Z" })],
      comments: [comment({ body: "thanks" }), comment({ id: 100, created_at: "2026-12-15T09:00:00Z" })],
    });
    expect(await pollRepository(get, repo, since)).toEqual([]);
    // No issue is fetched for a comment that holds no command.
    expect(get.calls.some((c) => /\/issues\/\d+$/.test(c))).toBe(false);
  });

  it("finds /gustwork fix on a pull request", async () => {
    const pr = { number: 7, title: "Faster search", body: "", html_url: "https://github.com/acme/api/pull/7", pull_request: {}, state: "open" };
    const [d] = await pollRepository(fakeGitHub({ comments: [comment({ body: "/gustwork fix", issue_url: "https://api.github.com/repos/acme/api/issues/7" })], issues: { 7: pr } }), repo, since);
    expect(parseFixTrigger(d!.event, d!.payload)).toMatchObject({ trigger: { repo, pr: 7, sender: "ada" }, check: { login: "ada" } });
  });

  it("reads a command from an organization member whose membership is private (gustwork#385)", async () => {
    // GitHub's own words for such a member, to an App that may not read the organization's members.
    const hidden = comment({ author_association: "NONE" });
    const [d] = await pollRepository(fakeGitHub({ comments: [hidden], issues: { 3: { number: 3, title: "Slow search", state: "open" } } }), repo, since);
    expect(parseIssueTrigger(d!.event, d!.payload)).toMatchObject({ trigger: { command: "plan", sender: "ada" }, check: { login: "ada" } });
  });
});

describe("deduplication", () => {
  it("gives the same event the same key when overlapping polls list it again", async () => {
    const data = { pulls: [pull()], events: [labelled()], comments: [comment()], issues: { 3: { number: 3 } } };
    const first = await pollRepository(fakeGitHub(data), repo, since);
    const again = await pollRepository(fakeGitHub(data), repo, new Date(since.getTime() - 60_000));
    expect(again.map((d) => d.key)).toEqual(first.map((d) => d.key));
    expect(new Set(first.map((d) => d.key)).size).toBe(3);
  });

  it("lists a comment once when GitHub returns it twice", async () => {
    const got = await pollRepository(fakeGitHub({ comments: [comment(), comment()], issues: { 3: { number: 3 } } }), repo, since);
    expect(got).toHaveLength(1);
  });

  it("reviews a pull request once per commit, whatever else changes on it", async () => {
    const [a] = await pollRepository(fakeGitHub({ pulls: [pull()] }), repo, since);
    const [b] = await pollRepository(fakeGitHub({ pulls: [pull({ updated_at: "2026-12-15T10:30:00Z" })] }), repo, since);
    const [c] = await pollRepository(fakeGitHub({ pulls: [pull({ head: { sha: "b".repeat(40), ref: "feature", repo: { full_name: repo } } })] }), repo, since);
    expect(a!.key).toBe(b!.key);
    expect(c!.key).not.toBe(a!.key);
  });

  it("reviews a draft when it is marked ready, though its commit stays the same (gustwork#385)", async () => {
    const [draft] = await pollRepository(fakeGitHub({ pulls: [pull({ draft: true })] }), repo, since);
    const [ready] = await pollRepository(fakeGitHub({ pulls: [pull({ draft: false, updated_at: "2026-12-15T10:30:00Z" })] }), repo, since);
    expect(parsePullRequestEvent(draft!.event, draft!.payload)).toMatchObject({ draft: true, headSha: SHA });
    expect(parsePullRequestEvent(ready!.event, ready!.payload)).toMatchObject({ draft: false, headSha: SHA });
    expect(ready!.key).not.toBe(draft!.key);
  });

  it("keys a comment and a label the same way a webhook delivery of them is keyed", async () => {
    const [label, said] = await pollRepository(fakeGitHub({ events: [labelled()], comments: [comment()], issues: { 3: { number: 3 } } }), repo, since);
    // What GitHub's webhook sends for the same two events: the issue updated when the label was added.
    const webhookLabel = { action: "labeled", label: { name: "gustwork" }, issue: { number: 3, updated_at: "2026-12-15T10:02:00Z" }, repository: { full_name: "Acme/API" } };
    const webhookComment = { action: "created", comment: { id: 99, body: "/gustwork plan" }, issue: { number: 3 }, repository: { full_name: repo } };
    expect(githubEventKey("issues", webhookLabel)).toBe(label!.key);
    expect(githubEventKey("issue_comment", webhookComment)).toBe(said!.key);
  });

  it("lists only the events the webhook doesn't deliver", async () => {
    const get = fakeGitHub({ pulls: [pull()], events: [labelled()], comments: [comment()], issues: { 3: { number: 3 } } });
    const got = await pollRepository(get, repo, since, { events: ["issues"] });
    expect(got.map((d) => d.event)).toEqual(["issues"]);
    expect(get.calls.every((c) => c.includes("/issues/events?"))).toBe(true);
  });

  it("says where to start next when the comments listing is cut off", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: i, body: "thanks", created_at: "2026-12-15T10:01:00Z", updated_at: `2026-12-15T10:${String(i % 60).padStart(2, "0")}:00Z`, issue_url: "https://api.github.com/repos/acme/api/issues/3" }));
    const get: GitHubGet = async (path) => (path.includes("/issues/comments?") ? many : []);
    expect((await pollRepository(get, repo, since)).readUntil).toEqual(new Date(many[99]!.updated_at));
    expect((await pollRepository(fakeGitHub({ comments: [comment()] }), repo, since)).readUntil).toBeUndefined();
  });

  it("keeps the delivery id for every other event", () => {
    expect(githubEventKey("pull_request", { action: "opened", repository: { full_name: repo } })).toBeNull();
    expect(githubEventKey("issue_comment", { action: "edited", comment: { id: 1 }, repository: { full_name: repo } })).toBeNull();
    expect(githubEventKey("issues", { action: "labeled", label: { name: "x" }, issue: { number: 1 }, repository: { full_name: repo } })).toBeNull();
  });
});

describe("checking what GitHub's webhook delivers", () => {
  const app = (deliveries: unknown) => ({
    request: async (_m: string, path: string) => {
      if (path === "/app") return { slug: "gw", events: ["pull_request", "issues"] };
      if (deliveries instanceof Error) throw deliveries;
      return deliveries;
    },
  });

  it("counts the subscribed events while the latest delivery succeeded", async () => {
    const check = await checkAppWebhook(app([{ delivered_at: "2026-12-15T10:00:00Z", status_code: 200, status: "OK", event: "installation" }]));
    expect(check).toEqual({ subscribed: ["pull_request", "issues"], last: { at: new Date("2026-12-15T10:00:00Z"), ok: true, status: "OK" } });
    expect(deliveredEvents(check)).toEqual(["pull_request", "issues"]);
  });

  it("counts nothing once a delivery fails, as when a tunnel stops", async () => {
    const check = await checkAppWebhook(app([{ delivered_at: "2026-12-15T10:00:00Z", status_code: 502, status: "Bad Gateway" }]));
    expect(check.last).toMatchObject({ ok: false, status: "Bad Gateway" });
    expect(deliveredEvents(check)).toEqual([]);
  });

  it("counts nothing with no delivery on record, or no webhook at all", async () => {
    expect(deliveredEvents(await checkAppWebhook(app([])))).toEqual([]);
    expect(await checkAppWebhook(app(new Error("404")))).toEqual({ subscribed: ["pull_request", "issues"], last: null });
    expect(deliveredEvents(null)).toEqual([]);
  });
});

describe("adding a webhook to an App created without one", () => {
  it("sets the URL and secret, then points at the App's settings page", async () => {
    const request = vi.fn(async (method: string, path: string) => (path === "/app" ? { slug: "gustwork-1", owner: { login: "acme", type: "Organization" } } : {}));
    const page = await setAppWebhook({ request }, { gustworkUrl: "https://abc.trycloudflare.com/", secret: "s3cret", web: "https://github.com" });
    expect(request).toHaveBeenCalledWith("PATCH", "/app/hook/config", { url: "https://abc.trycloudflare.com/api/webhooks/github", secret: "s3cret", content_type: "json", insecure_ssl: "0" });
    expect(page).toBe("https://github.com/organizations/acme/settings/apps/gustwork-1");
    expect(appSettingsUrl("https://ghe.acme.com/", "gw", null)).toBe("https://ghe.acme.com/settings/apps/gw");
  });
});
