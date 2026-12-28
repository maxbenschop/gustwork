import { beforeEach, describe, expect, it, vi } from "vitest";

/** One App row, the workspaces' repositories, what GitHub lists, and what the handler was given. */
const state = vi.hoisted(() => ({
  app: null as null | { id: string; organizationId: string; webhookSecretEnc: string | null; polledUntil: Date | null },
  repos: ["acme/api"],
  /** What GitHub says about the App's webhook: subscribed events and its delivery log, newest first. */
  hook: { events: [] as string[], deliveries: [] as unknown[] },
  calls: [] as string[],
  pulls: [] as unknown[],
  comments: [] as unknown[],
  handled: [] as { name: string; payload: unknown }[],
  updates: [] as Record<string, unknown>[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@gustwork/db", async (orig) => ({
  ...(await orig<typeof import("@gustwork/db")>()),
  ...(await import("@/test/fake-deliveries")),
  withOrganization: (_id: string, fn: () => unknown) => fn(),
  isHosted: () => false,
}));
vi.mock("./db", async () => {
  const { githubApps } = await vi.importActual<typeof import("@gustwork/db")>("@gustwork/db");
  const rows = (table: unknown) => (table === githubApps ? (state.app ? [state.app] : []) : state.repos.map((repo) => ({ repo })));
  const chain = (result: unknown[]) => {
    const c: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok) };
    for (const k of ["where", "orderBy", "limit"]) c[k] = () => c;
    return c;
  };
  return {
    db: {
      select: () => ({ from: (t: unknown) => chain(rows(t)) }),
      update: () => ({
        set: (v: Record<string, unknown>) => ({
          where: async () => {
            state.updates.push(v);
            if (state.app && v.polledUntil) state.app.polledUntil = v.polledUntil as Date;
          },
        }),
      }),
    },
  };
});
vi.mock("./code-host", () => ({ webhookHostScope: async (kind: string) => ({ kind, fallback: kind }) }));
let skip = false;
let unsure = false;
vi.mock("./github-events", () => ({
  handleGitHubEvent: async (name: string, payload: unknown) => (
    state.handled.push({ name, payload }), unsure ? Response.json({ error: "GitHub couldn't say" }, { status: 503 }) : skip ? Response.json({ ok: true, skipped: "refused" }) : Response.json({ ok: true, started: "plan" }, { status: 202 })
  ),
}));
vi.mock("./github", () => ({
  githubConnection: async () => ({
    kind: "app",
    source: "database",
    urls: { api: "https://api.github.test", web: "https://github.test" },
    auth: () => ({ token: async () => "t", invalidate: () => {} }),
    app: {
      request: async (_m: string, path: string) => {
        state.calls.push(path);
        if (path === "/app") return { slug: "gw", events: state.hook.events };
        if (path.startsWith("/app/hook/deliveries")) return state.hook.deliveries;
        const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
        if (path.includes("/pulls?")) return page === 1 ? state.pulls : [];
        if (path.includes("/issues/comments?")) return page === 1 ? state.comments : [];
        if (/\/issues\/\d+$/.test(path)) return { number: 3, title: "Slow search", body: "", html_url: "https://github.test/acme/api/issues/3", state: "open" };
        return [];
      },
    },
  }),
}));

const { pollGitHubOnce, githubDeliveryMode } = await import("./github-poll");
const { forgetWebhookCheck } = await import("./github-webhook");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const comment = (id: number, at: string) => ({
  id,
  body: "/gustwork plan",
  created_at: at,
  updated_at: at,
  issue_url: "https://api.github.test/repos/acme/api/issues/3",
  author_association: "MEMBER",
  user: { login: "ada", type: "User", id: 5 },
});

beforeEach(() => {
  forgetDeliveries();
  vi.unstubAllEnvs();
  forgetWebhookCheck();
  skip = unsure = false;
  state.app = { id: "app", organizationId: "org", webhookSecretEnc: null, polledUntil: null };
  state.hook = { events: [], deliveries: [] };
  state.calls = [];
  state.pulls = [];
  state.comments = [];
  state.handled = [];
  state.updates = [];
});

describe("polling GitHub (HALL-148)", () => {
  it("starts from now on the first pass: what happened before is history", async () => {
    state.comments = [comment(1, "2026-12-15T09:59:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:00:00Z"))).toEqual({ repos: 0, handled: 0, failed: [] });
    expect(state.app!.polledUntil).toEqual(new Date("2026-12-15T10:00:00Z"));
    expect(state.handled).toEqual([]);
  });

  it("hands a new /gustwork comment to the webhook's handler once, however often it is listed", async () => {
    state.app!.polledUntil = new Date("2026-12-15T10:00:00Z");
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toMatchObject({ repos: 1, handled: 1 });
    expect(state.handled).toMatchObject([{ name: "issue_comment", payload: { action: "created", comment: { id: 1 } } }]);
    // The next pass looks a minute back and lists it again: it is not handled twice.
    expect(await pollGitHubOnce(new Date("2026-12-15T10:04:00Z"))).toMatchObject({ handled: 0 });
    expect(state.handled).toHaveLength(1);
  });

  it("hands over a draft again once it is marked ready, on the commit it was skipped for (gustwork#385)", async () => {
    state.app!.polledUntil = new Date("2026-12-15T10:00:00Z");
    const pull = (draft: boolean, updated: string) => ({ number: 7, draft, created_at: "2026-12-15T10:01:00Z", updated_at: updated, head: { sha: "a".repeat(40), ref: "feature" }, base: { ref: "main" } });
    // The review is skipped while it is a draft, and polling remembers that.
    skip = true;
    state.pulls = [pull(true, "2026-12-15T10:01:00Z")];
    await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"));
    expect(state.handled).toMatchObject([{ name: "pull_request", payload: { pull_request: { number: 7, draft: true } } }]);
    // Marked ready without a push.
    skip = false;
    state.pulls = [pull(false, "2026-12-15T10:03:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:04:00Z"))).toMatchObject({ handled: 1 });
    expect(state.handled[1]).toMatchObject({ name: "pull_request", payload: { pull_request: { number: 7, draft: false } } });
    // Another change on the same commit, such as a comment, starts nothing more.
    state.pulls = [pull(false, "2026-12-15T10:05:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:06:00Z"))).toMatchObject({ handled: 0 });
    expect(state.handled).toHaveLength(2);
  });

  it("polls for an App created with a webhook GitHub can't reach (HALL-157)", async () => {
    // Created on a Tailscale name: the manifest had a webhook, and every delivery fails to connect.
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: null };
    state.hook = { events: ["pull_request", "issues", "issue_comment", "push", "repository", "deployment_status"], deliveries: [{ delivered_at: "2026-12-15T09:00:00Z", status_code: 0, status: "failed to connect" }] };
    expect(await pollGitHubOnce(new Date("2026-12-15T10:00:00Z"))).toEqual({ repos: 0, handled: 0, failed: [] });
    expect(state.app!.polledUntil).toEqual(new Date("2026-12-15T10:00:00Z"));
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toMatchObject({ repos: 1, handled: 1 });
    expect(state.handled).toMatchObject([{ name: "issue_comment", payload: { comment: { id: 1 } } }]);
  });

  it("polls for an App created with a webhook that has never delivered", async () => {
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: new Date("2026-12-15T10:00:00Z") };
    state.hook = { events: ["pull_request", "issues", "issue_comment", "push", "repository", "deployment_status"], deliveries: [] };
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toMatchObject({ handled: 1 });
  });

  it("does nothing when turned off", async () => {
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: null, polledUntil: new Date("2026-12-15T10:00:00Z") };
    vi.stubEnv("GUSTWORK_GITHUB_POLL_MINUTES", "off");
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toBeNull();
    expect(state.handled).toEqual([]);
  });

  it("keeps polling for the events a working webhook isn't subscribed to", async () => {
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: new Date("2026-12-15T10:00:00Z") };
    // Active ticked, but only pull requests: GitHub still delivers installation events, and they succeed.
    state.hook = { events: ["pull_request"], deliveries: [{ delivered_at: "2026-12-15T10:00:30Z", status_code: 200, status: "OK", event: "installation" }] };
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toMatchObject({ handled: 1 });
    expect(state.calls.some((c) => c.includes("/pulls?"))).toBe(false);
    expect(state.calls.some((c) => c.includes("/issues/comments?"))).toBe(true);
  });

  it("only keeps its place while the webhook delivers everything, and takes over when deliveries fail", async () => {
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: new Date("2026-12-15T10:00:00Z") };
    state.hook = { events: ["pull_request", "issues", "issue_comment", "push", "repository", "deployment_status"], deliveries: [{ delivered_at: "2026-12-15T10:00:30Z", status_code: 202, status: "Accepted" }] };
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toEqual({ repos: 0, handled: 0, failed: [] });
    expect(state.app!.polledUntil).toEqual(new Date("2026-12-15T10:02:00Z"));
    expect(state.handled).toEqual([]);
    // The tunnel stopped: GitHub's deliveries fail, and polling picks up from its place.
    forgetWebhookCheck();
    state.hook.deliveries = [{ delivered_at: "2026-12-15T10:03:00Z", status_code: 502, status: "Bad Gateway" }];
    state.comments = [comment(2, "2026-12-15T10:03:00Z")];
    expect(await pollGitHubOnce(new Date("2026-12-15T10:04:00Z"))).toMatchObject({ handled: 1 });
    expect(state.handled).toMatchObject([{ payload: { comment: { id: 2 } } }]);
  });

  it("handles a skipped event once, not on every pass that lists it again", async () => {
    state.app!.polledUntil = new Date("2026-12-15T10:00:00Z");
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    skip = true;
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toMatchObject({ handled: 0 });
    expect(await pollGitHubOnce(new Date("2026-12-15T10:04:00Z"))).toMatchObject({ handled: 0 });
    expect(state.handled).toHaveLength(1);
  });

  it("reads a comment again after GitHub couldn't say who may push, until it can (gustwork#464)", async () => {
    state.app!.polledUntil = new Date("2026-12-15T10:00:00Z");
    state.comments = [comment(1, "2026-12-15T10:01:00Z")];
    unsure = true;
    expect(await pollGitHubOnce(new Date("2026-12-15T10:02:00Z"))).toEqual({ repos: 1, handled: 0, failed: ["acme/api"] });
    // The next pass starts from the same place, so a comment from an hour ago is still listed.
    expect(state.app!.polledUntil).toEqual(new Date("2026-12-15T10:00:00Z"));
    unsure = false;
    expect(await pollGitHubOnce(new Date("2026-12-15T11:02:00Z"))).toMatchObject({ handled: 1, failed: [] });
    expect(await pollGitHubOnce(new Date("2026-12-15T11:04:00Z"))).toMatchObject({ handled: 0 });
    expect(state.handled).toHaveLength(2);
  });

  it("says how GitHub's events reach the install", async () => {
    expect(await githubDeliveryMode()).toEqual({ mode: "polling", delivered: [], subscribed: [], pollMinutes: 2, lastDelivery: null, waiting: false, canAdd: true });
    // "Add webhook" was pressed: still polling until GitHub delivers.
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: new Date() };
    expect(await githubDeliveryMode()).toMatchObject({ mode: "polling", waiting: true });
    // Every event subscribed and delivered.
    forgetWebhookCheck();
    state.hook = { events: ["pull_request", "issues", "issue_comment", "push", "repository", "deployment_status"], deliveries: [{ delivered_at: "2026-12-15T10:00:30Z", status_code: 200, status: "OK" }] };
    expect(await githubDeliveryMode()).toMatchObject({ mode: "webhooks", waiting: false, lastDelivery: { ok: true } });
    // The latest delivery failed: not webhooks any more.
    forgetWebhookCheck();
    state.hook.deliveries = [{ delivered_at: "2026-12-15T11:00:00Z", status_code: 0, status: "failed to connect" }];
    // The latest delivery failed: GitHub can't reach the address, which nobody can fix by ticking boxes on GitHub.
    expect(await githubDeliveryMode()).toMatchObject({ mode: "polling", delivered: [], waiting: false, lastDelivery: { ok: false, status: "failed to connect" } });
    // Created with a webhook that fails (HALL-157): the same, not "webhooks".
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: "sealed", polledUntil: null };
    expect(await githubDeliveryMode()).toMatchObject({ mode: "polling", waiting: false, canAdd: true });
    state.app = { id: "app", organizationId: "org", webhookSecretEnc: null, polledUntil: null };
    vi.stubEnv("GUSTWORK_GITHUB_POLL_MINUTES", "off");
    expect(await githubDeliveryMode()).toMatchObject({ mode: "none" });
  });
});
