/** The webhook is the one way into Gustwork without a signed-in person: it must refuse anything GitHub didn't sign. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  events: [] as unknown[],
  result: { queued: "run-1" } as Record<string, string>,
  issues: [] as unknown[],
  issueResult: { started: "plan", runId: "run-2", sessionId: "s-1" } as Record<string, string>,
  codeJobs: [] as unknown[],
  merges: [] as unknown[],
  deploys: [] as unknown[],
  deployIgnored: null as string | null,
  fixes: [] as unknown[],
  fixResult: { started: "address-feedback", runId: "run-4", sessionId: "s-1" } as Record<string, string | null>,
  /** What GitHub answers when asked for a commenter's permission on the repository; null: it doesn't answer. */
  permission: "write" as string | null,
}));
vi.mock("@/lib/deploys", () => ({
  recordMerge: async (m: unknown) => {
    state.merges.push(m);
    return { runId: "run-3" };
  },
  recordDeployment: async (d: unknown, source: string) => {
    if (state.deployIgnored) return { recorded: false, reason: state.deployIgnored };
    state.deploys.push({ d, source });
    return { recorded: true, deploymentId: "dep-1", runId: "run-3", status: "failure" };
  },
}));
vi.mock("@/lib/auto-review", () => ({
  queueAutoReview: async (e: unknown) => {
    state.events.push(e);
    return state.result;
  },
}));
vi.mock("@/lib/issues", () => ({
  startFromIssue: async (t: unknown) => {
    state.issues.push(t);
    return state.issueResult;
  },
}));

vi.mock("@/lib/feedback", () => ({
  fixFromComment: async (t: unknown, host: string, mayFix: () => Promise<boolean>) => {
    state.fixes.push({ t, host, allowed: await mayFix() });
    return state.fixResult;
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/code-host", () => ({ webhookHostScope: async (kind: string) => ({ kind, fallback: kind }) }));
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), ...(await import("@/test/fake-deliveries")) }));
vi.mock("@/lib/queue", () => ({
  enqueueCodeIndex: async (j: unknown) => void state.codeJobs.push(j),
}));

/** The secret GitHub issued with an App created under Admin → Setup; used when GITHUB_WEBHOOK_SECRET is unset. */
let storedSecret: string | null = null;
vi.mock("@/lib/github", () => ({
  githubWebhookSecret: async () => process.env.GITHUB_WEBHOOK_SECRET || storedSecret,
  githubConnection: async () => ({ kind: "token", source: "env", urls: { api: "https://github.test/api/v3" }, auth: () => ({ token: async () => "t" }) }),
}));

const { POST } = await import("./route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const SECRET = "s3cret";
const SHA = "a".repeat(40);
const opened = {
  action: "opened",
  repository: { full_name: "acme/api" },
  pull_request: { number: 7, draft: false, user: { type: "User" }, head: { ref: "fix", sha: SHA, repo: { full_name: "acme/api" } }, base: { ref: "main" } },
};
const sign = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const deliver = (body: string, headers: Record<string, string> = {}) =>
  POST(new Request("http://gustwork.test/api/webhooks/github", { method: "POST", body, headers: { "x-github-event": "pull_request", ...headers } }));

/** GitHub's answer about @sam on acme/api, or nothing for any other request. */
const permission = (url: string) => {
  if (String(url) !== "https://github.test/api/v3/repos/acme/api/collaborators/sam/permission") return null;
  // More than an hour away: not worth waiting for, so the answer comes back at once.
  if (state.permission === "limited") return new Response("{}", { status: 429, headers: { "retry-after": "3700" } });
  return state.permission === null ? new Response("{}", { status: 404 }) : Response.json({ permission: state.permission });
};

beforeEach(() => {
  forgetDeliveries();
  state.deployIgnored = null;
  state.events = [];
  state.result = { queued: "run-1" };
  state.issues = [];
  state.merges = [];
  state.deploys = [];
  state.issueResult = { started: "plan", runId: "run-2", sessionId: "s-1" };
  state.fixes = [];
  state.fixResult = { started: "address-feedback", runId: "run-4", sessionId: "s-1" };
  state.permission = "write";
  vi.stubGlobal("fetch", async (url: string) => permission(url) ?? new Response(null, { status: 404 }));
  vi.stubEnv("GITHUB_WEBHOOK_SECRET", SECRET);
  storedSecret = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/webhooks/github", () => {
  it("verifies with the secret of the App connected from the setup checklist when GITHUB_WEBHOOK_SECRET is unset", async () => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "");
    const body = JSON.stringify(opened);
    expect((await deliver(body, { "x-hub-signature-256": sign(body) })).status).toBe(503);
    storedSecret = "stored-secret";
    expect((await deliver(body, { "x-hub-signature-256": sign(body) })).status).toBe(401);
    expect((await deliver(body, { "x-hub-signature-256": sign(body, "stored-secret") })).status).toBe(202);
  });

  it("queues a review for a signed pull request event", async () => {
    const body = JSON.stringify(opened);
    const res = await deliver(body, { "x-hub-signature-256": sign(body) });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, queued: "run-1" });
    expect(state.events).toEqual([expect.objectContaining({ action: "opened", repo: "acme/api", number: 7, headSha: SHA })]);
  });

  it("refuses a delivery without a signature, or with a wrong one", async () => {
    const body = JSON.stringify(opened);
    const attempts: Record<string, string>[] = [{}, { "x-hub-signature-256": sign(body, "guess") }, { "x-hub-signature-256": "sha256=" }];
    for (const headers of attempts) {
      const res = await deliver(body, headers);
      expect(res.status).toBe(401);
    }
    expect(state.events).toEqual([]);
  });

  it("refuses a body that was changed after signing", async () => {
    const body = JSON.stringify(opened);
    const res = await deliver(body.replace('"number":7', '"number":8'), { "x-hub-signature-256": sign(body) });
    expect(res.status).toBe(401);
    expect(state.events).toEqual([]);
  });

  it("refuses everything while no secret is set", async () => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "");
    const body = JSON.stringify(opened);
    const res = await deliver(body, { "x-hub-signature-256": sign(body, "") });
    expect(res.status).toBe(503);
    expect(state.events).toEqual([]);
  });

  it("answers other signed events without queueing anything", async () => {
    const body = JSON.stringify({ zen: "Design for failure." });
    const res = await deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "ping" });
    expect(res.status).toBe(200);
    expect(state.events).toEqual([]);
  });

  it("says why a pull request was skipped", async () => {
    state.result = { skipped: "draft pull requests are skipped until they are ready for review" };
    const body = JSON.stringify(opened);
    const res = await deliver(body, { "x-hub-signature-256": sign(body) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: state.result.skipped });
  });

  it("rejects signed bodies that are not JSON", async () => {
    const res = await deliver("not json", { "x-hub-signature-256": sign("not json") });
    expect(res.status).toBe(400);
  });

  describe("issues", () => {
    const labeled = (name: string) =>
      JSON.stringify({
        action: "labeled",
        label: { name },
        issue: { number: 3, title: "Add search", body: "Please", html_url: "https://github.com/acme/api/issues/3" },
        repository: { full_name: "acme/api" },
        sender: { login: "sam", type: "User" },
      });

    it("starts a plan when an issue is labelled gustwork, on the same webhook as reviews", async () => {
      const body = labeled("gustwork");
      const res = await deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "issues" });
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true, started: "plan", runId: "run-2", sessionId: "s-1" });
      expect(state.issues).toMatchObject([{ command: "plan", issue: { repo: "acme/api", number: 3 } }]);
      expect(state.events).toEqual([]);
    });

    describe("redeliveries (HALL-95)", () => {
      const issueEvent = (body: string, delivery: string, event = "issues") => deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": event, "x-github-delivery": delivery });
      const commented = JSON.stringify({
        action: "created",
        repository: { full_name: "acme/api" },
        issue: { number: 3, title: "Add search", body: "Please", html_url: "https://github.com/acme/api/issues/3" },
        comment: { body: "/gustwork fix-flaky", author_association: "MEMBER" },
        sender: { login: "sam", type: "User" },
      });

      it("starts nothing for an issues delivery GitHub sends again, and answers 200", async () => {
        const body = labeled("gustwork:flaky");
        expect((await issueEvent(body, "72d3162e-cc78-11e3-81ab-4c9367dc0958")).status).toBe(202);
        const again = await issueEvent(body, "72d3162e-cc78-11e3-81ab-4c9367dc0958");
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
        expect(state.issues).toHaveLength(1);
      });

      it("starts nothing for an issue_comment delivery GitHub sends again", async () => {
        expect((await issueEvent(commented, "d-1", "issue_comment")).status).toBe(202);
        expect(await (await issueEvent(commented, "d-1", "issue_comment")).json()).toEqual({ ok: true, skipped: "already handled" });
        expect(state.issues).toHaveLength(1);
      });

      it("acts on two different events for the same issue, even with the same body", async () => {
        const body = labeled("gustwork");
        expect((await issueEvent(body, "d-1")).status).toBe(202);
        expect((await issueEvent(body, "d-2")).status).toBe(202);
        expect((await issueEvent(commented, "d-3", "issue_comment")).status).toBe(202);
        expect(state.issues).toHaveLength(3);
      });

      it("keys a new comment and an added label by what they are, so one polling already handled isn't handled again (HALL-148)", async () => {
        const comment = JSON.stringify({ ...JSON.parse(commented), comment: { id: 99, body: "/gustwork plan", author_association: "MEMBER" } });
        expect((await issueEvent(comment, "d-1", "issue_comment")).status).toBe(202);
        // Polling found the same comment first, or GitHub's webhook came on mid-poll: another key, the same comment.
        expect(await (await issueEvent(comment, "d-2", "issue_comment")).json()).toEqual({ ok: true, skipped: "already handled" });
        const label = JSON.stringify({ ...JSON.parse(labeled("gustwork")), issue: { number: 3, title: "Add search", body: "", html_url: "", updated_at: "2026-12-15T10:02:00Z" } });
        expect((await issueEvent(label, "d-3")).status).toBe(202);
        expect(await (await issueEvent(label, "d-4")).json()).toEqual({ ok: true, skipped: "already handled" });
        expect(state.issues).toHaveLength(2);
      });

      it("acts on a delivery sent again after the reason it was skipped is fixed", async () => {
        const body = labeled("gustwork");
        state.issueResult = { ignored: "no workspace for acme/api" };
        expect(await (await issueEvent(body, "d-1")).json()).toEqual({ ok: true, skipped: "no workspace for acme/api" });
        // Still skipped for the same reason, not as "already handled".
        expect(await (await issueEvent(body, "d-1")).json()).toEqual({ ok: true, skipped: "no workspace for acme/api" });
        state.issueResult = { started: "plan", runId: "run-2", sessionId: "s-1" };
        expect((await issueEvent(body, "d-1")).status).toBe(202);
        expect(await (await issueEvent(body, "d-1")).json()).toEqual({ ok: true, skipped: "already handled" });
      });

      it("replies on the issue when a request is refused for want of a linked Gustwork account, and stays quiet otherwise (gustwork#225)", async () => {
        const posts: { url: string; body: unknown }[] = [];
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          const asked = permission(url);
          if (asked) return asked;
          posts.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
          return Response.json({ id: 1 }, { status: 201 });
        });
        state.issueResult = { ignored: "@sam can't start work here", reply: "@sam, Gustwork didn't start `plan`: link your account." };
        expect(await (await issueEvent(commented, "d-1", "issue_comment")).json()).toEqual({ ok: true, skipped: "@sam can't start work here" });
        expect(posts).toEqual([{ url: "https://github.test/api/v3/repos/acme/api/issues/3/comments", body: { body: "@sam, Gustwork didn't start `plan`: link your account." } }]);
        // No reply to give (told recently, or ignored for another reason): nothing is posted.
        state.issueResult = { ignored: "@sam can't start work here" };
        await issueEvent(commented, "d-2", "issue_comment");
        expect(posts).toHaveLength(1);
      });

      it("still answers the delivery when GitHub refuses the reply", async () => {
        vi.stubGlobal("fetch", async (url: string) => permission(url) ?? new Response("nope", { status: 403 }));
        vi.spyOn(console, "error").mockImplementation(() => {});
        state.issueResult = { ignored: "@sam can't start work here", reply: "@sam, link your account." };
        const res = await issueEvent(commented, "d-1", "issue_comment");
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, skipped: "@sam can't start work here" });
      });

      it("doesn't record a delivery with a bad signature, so it can't use up a real one's id", async () => {
        const body = labeled("gustwork");
        expect((await deliver(body, { "x-hub-signature-256": sign(body, "guess"), "x-github-event": "issues", "x-github-delivery": "d-1" })).status).toBe(401);
        expect((await issueEvent(body, "d-1")).status).toBe(202);
      });
    });

    describe("/gustwork comments on an issue", () => {
      const said = (association: string) =>
        JSON.stringify({
          action: "created",
          repository: { full_name: "acme/api" },
          issue: { number: 3, title: "Add search", body: "Please", html_url: "https://github.com/acme/api/issues/3" },
          comment: { id: 99, body: "/gustwork plan", author_association: association, user: { login: "sam", type: "User", id: 5 } },
          sender: { login: "sam", type: "User", id: 5 },
        });
      const send = (body: string, event = "issue_comment") => deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": event });
      const refused = { ok: true, skipped: "only people who may push to the repository can start work with a comment" };

      it("starts work for someone who may push, also when GitHub hides that they are a member (gustwork#385)", async () => {
        // A member whose membership is private reads as an outsider to an App without access to the organization's members.
        const res = await send(said("NONE"));
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ ok: true, started: "plan", runId: "run-2", sessionId: "s-1" });
        expect(state.issues).toMatchObject([{ command: "plan", sender: "sam", senderId: "5" }]);
      });

      it("does the same with a comment that polling found", async () => {
        const { handleGitHubEvent } = await import("@/lib/github-events");
        expect((await handleGitHubEvent("issue_comment", JSON.parse(said("CONTRIBUTOR")))).status).toBe(202);
        state.permission = "read";
        expect(await (await handleGitHubEvent("issue_comment", JSON.parse(said("MEMBER")))).json()).toEqual(refused);
        expect(state.issues).toHaveLength(1);
      });

      it("starts nothing for someone who can only read, member or not, or when GitHub doesn't say", async () => {
        for (const [permission, association] of [["read", "MEMBER"], ["none", "NONE"], [null, "MEMBER"]] as const) {
          state.permission = permission;
          const res = await send(said(association));
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual(refused);
        }
        expect(state.issues).toEqual([]);
      });

      it("fails the delivery when GitHub can't say, and handles the comment when it comes again (gustwork#464)", async () => {
        const again = () => deliver(said("MEMBER"), { "x-hub-signature-256": sign(said("MEMBER")), "x-github-event": "issue_comment", "x-github-delivery": "d-1" });
        state.permission = "limited";
        expect((await again()).status).toBe(503);
        expect(state.issues).toEqual([]);
        state.permission = "write";
        expect((await again()).status).toBe(202);
        expect(state.issues).toHaveLength(1);
      });

      it("asks nothing about a label, which takes triage access on GitHub", async () => {
        state.permission = null;
        expect((await send(labeled("gustwork"), "issues")).status).toBe(202);
        expect(state.issues).toHaveLength(1);
      });
    });

    describe("/gustwork fix on a pull request", () => {
      const fixComment = (over: Record<string, unknown> = {}) =>
        JSON.stringify({
          action: "created",
          repository: { full_name: "acme/api" },
          issue: { number: 12, state: "open", pull_request: { url: "https://api.github.com/repos/acme/api/pulls/12" } },
          comment: { body: "/gustwork fix keep the old column", author_association: "MEMBER", user: { login: "sam", type: "User" } },
          sender: { login: "sam", type: "User" },
          ...over,
        });
      const send = (body: string, delivery = "f-1") => deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "issue_comment", "x-github-delivery": delivery });

      it("hands the comment to the agent once GitHub says the commenter may push", async () => {
        const res = await send(fixComment());
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ ok: true, started: "address-feedback", runId: "run-4", sessionId: "s-1" });
        expect(state.fixes).toEqual([{ t: { repo: "acme/api", pr: 12, sender: "sam", instructions: "keep the old column" }, host: "GitHub", allowed: true }]);
        expect(state.issues).toHaveLength(0);
      });

      it("says no for a commenter with read access, and for one GitHub won't vouch for", async () => {
        state.permission = "read";
        await send(fixComment());
        state.permission = null;
        await send(fixComment(), "f-2");
        expect(state.fixes.map((f) => (f as { allowed: boolean }).allowed)).toEqual([false, false]);
      });

      it("says yes for a commenter who may push, also when GitHub hides that they are a member (gustwork#385)", async () => {
        await send(fixComment({ comment: { body: "/gustwork fix", author_association: "NONE", user: { login: "sam", type: "User" } } }));
        expect(state.fixes).toMatchObject([{ allowed: true }]);
      });

      it("answers 200 with the reason when nothing starts", async () => {
        state.fixResult = { ignored: "@sam may not push to acme/api" };
        const res = await send(fixComment());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, skipped: "@sam may not push to acme/api" });
      });

      it("starts nothing twice for a delivery GitHub sends again", async () => {
        await send(fixComment());
        expect(await (await send(fixComment())).json()).toEqual({ ok: true, skipped: "already handled" });
        expect(state.fixes).toHaveLength(1);
      });

      it("leaves other pull request comments, and the same command on an issue, alone", async () => {
        await send(fixComment({ comment: { body: "Looks good", author_association: "MEMBER", user: { login: "sam", type: "User" } } }));
        await send(fixComment({ issue: { number: 3, title: "Add search", body: "", html_url: "https://github.com/acme/api/issues/3" } }), "f-2");
        expect(state.fixes).toHaveLength(0);
      });
    });

    it("refuses an unsigned issue event", async () => {
      const body = labeled("gustwork");
      const res = await deliver(body, { "x-hub-signature-256": sign(body, "guess"), "x-github-event": "issues" });
      expect(res.status).toBe(401);
      expect(state.issues).toEqual([]);
    });

    it("says why an issue event started nothing", async () => {
      const body = labeled("bug");
      const res = await deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "issues" });
      expect(await res.json()).toEqual({ ok: true, skipped: 'label "bug"' });
      state.issueResult = { ignored: "no workspace for acme/api" };
      const plan = labeled("gustwork");
      const res2 = await deliver(plan, { "x-hub-signature-256": sign(plan), "x-github-event": "issues" });
      expect(res2.status).toBe(200);
      expect(await res2.json()).toEqual({ ok: true, skipped: "no workspace for acme/api" });
    });
  });
});

describe("code search", () => {
  it("re-indexes a repository when its default branch is pushed to, and nothing else", async () => {
    state.codeJobs = [];
    const body = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "acme/api", default_branch: "main" } });
    const res = await deliver(body, { "x-github-event": "push", "x-hub-signature-256": sign(body) });
    expect(res.status).toBe(202);
    expect(state.codeJobs).toEqual([{ repo: "acme/api" }]);
    const other = JSON.stringify({ ref: "refs/heads/fix", repository: { full_name: "acme/api", default_branch: "main" } });
    expect((await (await deliver(other, { "x-github-event": "push", "x-hub-signature-256": sign(other) })).json()).skipped).toBeTruthy();
    expect(state.codeJobs).toHaveLength(1);
  });

  it("re-reads the App's repositories when its installation changes", async () => {
    state.codeJobs = [];
    const body = JSON.stringify({ action: "removed", repositories_removed: [{ full_name: "acme/secret" }] });
    await deliver(body, { "x-github-event": "installation_repositories", "x-hub-signature-256": sign(body) });
    expect(state.codeJobs).toEqual([{ discover: true }]);
  });
});

describe("deploys (docs/deploys.md)", () => {
  const MERGE = "b".repeat(40);
  it("records the merge commit of a merged pull request, on the same webhook as reviews, and queues no review", async () => {
    const body = JSON.stringify({
      action: "closed",
      repository: { full_name: "Acme/API" },
      pull_request: { number: 7, html_url: "https://github.com/Acme/API/pull/7", merged: true, merge_commit_sha: MERGE, merged_at: "2026-12-02T14:00:00Z" },
    });
    const res = await deliver(body, { "x-hub-signature-256": sign(body) });
    expect(await res.json()).toEqual({ ok: true, merged: "acme/api#7", matchedRun: "run-3" });
    expect(state.merges).toEqual([expect.objectContaining({ repo: "acme/api", number: 7, mergeSha: MERGE })]);
    expect(state.events).toEqual([]);
  });

  it("records a signed deployment status", async () => {
    const body = JSON.stringify({
      repository: { full_name: "acme/api" },
      deployment: { id: 5, sha: MERGE, environment: "production" },
      deployment_status: { state: "failure", environment: "production", description: "rolled back" },
    });
    const res = await deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "deployment_status" });
    expect(await res.json()).toEqual({ ok: true, deployment: "dep-1", matchedRun: "run-3" });
    expect(state.deploys).toEqual([{ d: expect.objectContaining({ sha: MERGE, status: "rolled_back" }), source: "github" }]);
  });

  it("records a deployment status redelivered once its repository has a workspace, and only once (HALL-95)", async () => {
    const body = JSON.stringify({
      repository: { full_name: "acme/api" },
      deployment: { id: 5, sha: MERGE, environment: "production" },
      deployment_status: { state: "failure", environment: "production", description: "rolled back" },
    });
    const headers = { "x-hub-signature-256": sign(body), "x-github-event": "deployment_status", "x-github-delivery": "dep-delivery-1" };
    state.deployIgnored = "No workspace in Gustwork uses acme/api.";
    expect(await (await deliver(body, headers)).json()).toEqual({ ok: true, skipped: "No workspace in Gustwork uses acme/api." });
    state.deployIgnored = null;
    expect(await (await deliver(body, headers)).json()).toEqual({ ok: true, deployment: "dep-1", matchedRun: "run-3" });
    expect(await (await deliver(body, headers)).json()).toEqual({ ok: true, skipped: "already handled" });
    expect(state.deploys).toHaveLength(1);
  });

  it("skips an inactive deployment status and refuses an unsigned one", async () => {
    const body = JSON.stringify({ repository: { full_name: "acme/api" }, deployment: { id: 5, sha: MERGE }, deployment_status: { state: "inactive" } });
    expect((await (await deliver(body, { "x-hub-signature-256": sign(body), "x-github-event": "deployment_status" })).json()).skipped).toBeTruthy();
    expect((await deliver(body, { "x-hub-signature-256": sign(body, "guess"), "x-github-event": "deployment_status" })).status).toBe(401);
    expect(state.deploys).toEqual([]);
  });
});
