import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubForge, issueKey, parseCodeIndexEvent, parseCommand, parseDeploymentStatus, parseIssueTrigger, parseMergedPullRequest, parsePullRequestEvent, TokenAuth, verifyWebhookSignature } from "../src/index";

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("verifyWebhookSignature", () => {
  const body = JSON.stringify({ action: "opened" });

  it("accepts the signature GitHub documents", () => {
    // The example from GitHub's "Validating webhook deliveries".
    expect(verifyWebhookSignature("It's a Secret to Everybody", "Hello, World!", "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17")).toBe(true);
    expect(verifyWebhookSignature("s3cret", Buffer.from(body), sign("s3cret", body))).toBe(true);
  });

  it("rejects a wrong secret, a changed body, and a missing or malformed header", () => {
    expect(verifyWebhookSignature("s3cret", body, sign("other", body))).toBe(false);
    expect(verifyWebhookSignature("s3cret", `${body} `, sign("s3cret", body))).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, null)).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, "")).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, "sha256=abc")).toBe(false);
    expect(verifyWebhookSignature("s3cret", body, sign("s3cret", body).replace("sha256=", "sha1="))).toBe(false);
  });

  it("rejects everything when no secret is set", () => {
    expect(verifyWebhookSignature("", body, sign("", body))).toBe(false);
  });
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const payload = (over: Record<string, unknown> = {}, prOver: Record<string, unknown> = {}) => ({
  action: "opened",
  repository: { full_name: "acme/api" },
  pull_request: {
    number: 7,
    draft: false,
    user: { login: "ana", type: "User" },
    head: { ref: "fix-typo", sha: A, repo: { full_name: "acme/api" } },
    base: { ref: "main" },
    ...prOver,
  },
  ...over,
});

describe("parsePullRequestEvent", () => {
  it("reads an opened pull request", () => {
    expect(parsePullRequestEvent("pull_request", payload())).toEqual({
      action: "opened",
      repo: "acme/api",
      number: 7,
      draft: false,
      baseRef: "main",
      headRef: "fix-typo",
      headSha: A,
      before: undefined,
      fromFork: false,
      authorIsBot: false,
    });
  });

  it("keeps the previous head on synchronize", () => {
    const e = parsePullRequestEvent("pull_request", payload({ action: "synchronize", before: B, after: A }));
    expect(e).toMatchObject({ action: "synchronize", before: B, headSha: A });
  });

  it("spots drafts, bots and forks", () => {
    expect(parsePullRequestEvent("pull_request", payload({}, { draft: true }))?.draft).toBe(true);
    expect(parsePullRequestEvent("pull_request", payload({}, { user: { login: "dependabot[bot]", type: "Bot" } }))?.authorIsBot).toBe(true);
    expect(parsePullRequestEvent("pull_request", payload({}, { head: { ref: "gustwork/x", sha: A, repo: { full_name: "mallory/api" } } }))?.fromFork).toBe(true);
    expect(parsePullRequestEvent("pull_request", payload({}, { head: { ref: "x", sha: A, repo: null } }))?.fromFork).toBe(true);
    // The fork is named, so a workspace that pushes to it can tell its own pull requests from anyone else's (#213).
    expect(parsePullRequestEvent("pull_request", payload({}, { head: { ref: "gustwork/x", sha: A, repo: { full_name: "mallory/api" } } }))?.headRepo).toBe("mallory/api");
    expect(parsePullRequestEvent("pull_request", payload({}, { head: { ref: "x", sha: A, repo: null } }))?.headRepo).toBeUndefined();
  });

  it("ignores other events and actions", () => {
    expect(parsePullRequestEvent("ping", { zen: "Keep it logically awesome." })).toBeNull();
    expect(parsePullRequestEvent("push", payload())).toBeNull();
    expect(parsePullRequestEvent("pull_request", payload({ action: "closed" }))).toBeNull();
    expect(parsePullRequestEvent("pull_request", payload({ action: "labeled" }))).toBeNull();
    expect(parsePullRequestEvent(null, payload())).toBeNull();
  });

  it("ignores payloads that are not shaped as expected", () => {
    expect(parsePullRequestEvent("pull_request", null)).toBeNull();
    expect(parsePullRequestEvent("pull_request", "opened")).toBeNull();
    expect(parsePullRequestEvent("pull_request", payload({ repository: { full_name: "acme/api; rm -rf /" } }))).toBeNull();
    expect(parsePullRequestEvent("pull_request", payload({}, { number: "7" }))).toBeNull();
    expect(parsePullRequestEvent("pull_request", payload({}, { head: { ref: "x", sha: "$(id)" } }))).toBeNull();
    // A `before` that is not a commit id is dropped, not passed on.
    expect(parsePullRequestEvent("pull_request", payload({ action: "synchronize", before: "HEAD; id" }))?.before).toBeUndefined();
  });
});

const issue = { number: 12, title: "Search is slow", body: "It takes 4s", html_url: "https://github.com/acme/api/issues/12" };
const repository = { full_name: "acme/api" };
const labeled = (name: string) => ({ action: "labeled", label: { name }, issue, repository, sender: { login: "sam", type: "User" } });
const comment = (body: string, o: { association?: string; type?: string } = {}) => ({
  action: "created",
  comment: { body, author_association: o.association ?? "MEMBER", user: { login: "sam", type: o.type ?? "User" } },
  issue,
  repository,
  sender: { login: "sam", type: o.type ?? "User" },
});

describe("parseCommand", () => {
  it("reads the command and the instructions after it", () => {
    expect(parseCommand("/gustwork plan")).toEqual({ command: "plan", instructions: "" });
    expect(parseCommand("  /Gustwork IMPLEMENT keep it small\nand add tests")).toEqual({ command: "implement", instructions: "keep it small\nand add tests" });
    expect(parseCommand("/gustwork fix-flaky")).toEqual({ command: "fix-flaky", instructions: "" });
  });
  it("reads `/gustwork fix`, the short path for small changes, apart from `fix-flaky`", () => {
    expect(parseCommand("/gustwork fix")).toEqual({ command: "fix", instructions: "" });
    expect(parseCommand("/Gustwork FIX only the copy\nnot the layout")).toEqual({ command: "fix", instructions: "only the copy\nnot the layout" });
    expect(parseCommand("/gustwork fix-flaky twice")).toEqual({ command: "fix-flaky", instructions: "twice" });
    for (const s of ["/gustwork fixes", "/gustwork fix-", "/gustwork fix-typo"]) expect(parseCommand(s)).toBeNull();
  });
  it("ignores anything else", () => {
    for (const s of ["/gustwork", "/gustwork deploy", "please /gustwork plan", "/gustworkplan", "> /gustwork plan", ""]) expect(parseCommand(s)).toBeNull();
  });
});

describe("parseIssueTrigger", () => {
  it("starts a plan when an issue is labelled gustwork", () => {
    const r = parseIssueTrigger("issues", labeled("gustwork"));
    expect(r).toEqual({
      trigger: {
        command: "plan",
        issue: { tracker: "github", repo: "acme/api", number: 12, url: issue.html_url, title: "Search is slow", body: "It takes 4s" },
        sender: "sam",
        instructions: "",
      },
    });
  });

  it("starts the flaky-test fixer for gustwork:flaky", () => {
    expect(parseIssueTrigger("issues", labeled("gustwork:flaky"))).toMatchObject({ trigger: { command: "fix-flaky" } });
  });

  it("ignores other labels and actions", () => {
    expect(parseIssueTrigger("issues", labeled("bug"))).toHaveProperty("ignored");
    expect(parseIssueTrigger("issues", { ...labeled("gustwork"), action: "unlabeled" })).toHaveProperty("ignored");
    expect(parseIssueTrigger("push", labeled("gustwork"))).toHaveProperty("ignored");
  });

  it("reads a /gustwork comment, and names its author to check before anything starts", () => {
    expect(parseIssueTrigger("issue_comment", comment("/gustwork implement small PRs"))).toMatchObject({
      trigger: { command: "implement", instructions: "small PRs", sender: "sam" },
      check: { login: "sam" },
    });
  });

  it("goes by no association: GitHub hides a private member's from an App (gustwork#385)", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", undefined]) {
      const said = comment("/gustwork plan");
      expect(parseIssueTrigger("issue_comment", { ...said, comment: { ...said.comment, author_association: association } })).toMatchObject({ trigger: { command: "plan" }, check: { login: "sam" } });
    }
  });

  it("ignores a command nobody is named for, so there is always someone to check", () => {
    const said = comment("/gustwork plan");
    expect(parseIssueTrigger("issue_comment", { ...said, comment: { body: "/gustwork plan" }, sender: undefined })).toEqual({ ignored: "the comment names no user" });
  });

  it("asks for no check on a label: adding one takes triage access on GitHub", () => {
    expect(parseIssueTrigger("issues", labeled("gustwork"))).not.toHaveProperty("check");
  });

  it("passes on GitHub's numeric id of the person, which a linked Gustwork account is matched on (gustwork#225)", () => {
    const by = (id: unknown, type = "User") => ({ login: "sam", type, id });
    // A comment: its author, not whoever GitHub names as the event's sender.
    const c = comment("/gustwork fix-flaky");
    const authored = { ...c, comment: { ...c.comment, user: by(4242) }, sender: by(9) };
    expect(parseIssueTrigger("issue_comment", authored)).toMatchObject({ trigger: { command: "fix-flaky", sender: "sam", senderId: "4242" } });
    // A label: who added it.
    expect(parseIssueTrigger("issues", { ...labeled("gustwork"), sender: by(77) })).toMatchObject({ trigger: { command: "plan", senderId: "77" } });
    // A label a bot or an app added, and ids that aren't GitHub's, name no person.
    for (const sender of [by(77, "Bot"), by("77"), by(0), by(-3), by(1.5), { login: "sam", type: "User" }]) {
      const r = parseIssueTrigger("issues", { ...labeled("gustwork"), sender });
      expect("trigger" in r && r.trigger.senderId).toBeUndefined();
    }
  });

  it("ignores bots, including Gustwork's own comments", () => {
    expect(parseIssueTrigger("issue_comment", comment("/gustwork plan", { type: "Bot", association: "NONE" }))).toEqual({ ignored: "comment by a bot" });
    expect(parseIssueTrigger("issue_comment", comment("/gustwork plan", { type: "Bot" }))).toEqual({ ignored: "comment by a bot" });
  });

  it("ignores edited comments, pull requests and comments without a command", () => {
    expect(parseIssueTrigger("issue_comment", { ...comment("/gustwork plan"), action: "edited" })).toHaveProperty("ignored");
    expect(parseIssueTrigger("issue_comment", { ...comment("/gustwork plan"), issue: { ...issue, pull_request: {} } })).toHaveProperty("ignored");
    expect(parseIssueTrigger("issue_comment", comment("looks good"))).toHaveProperty("ignored");
    expect(parseIssueTrigger("issue_comment", {})).toHaveProperty("ignored");
  });

  it("keys sessions by issue, whatever the repository's case", () => {
    expect(issueKey({ tracker: "github", repo: "Acme/API", number: 12, url: "" })).toBe("github:acme/api#12");
  });
});

describe("GitHubForge.comment", () => {
  it("posts on the issue with the run's token", async () => {
    const calls: { url: string; method?: string; body: unknown; auth: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) });
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const forge = new GitHubForge(new TokenAuth("t0k"), { fetch: fetchImpl });
    await forge.comment({ tracker: "github", repo: "acme/api", number: 12, url: "" }, "Plan ready");
    expect(calls).toEqual([{ url: "https://api.github.com/repos/acme/api/issues/12/comments", method: "POST", body: { body: "Plan ready" }, auth: "Bearer t0k" }]);
  });
});

describe("parseCodeIndexEvent", () => {
  const push = (ref: string, extra: object = {}) => ({ ref, repository: { full_name: "acme/pay", default_branch: "main" }, ...extra });
  it("re-indexes a repository on a push to its default branch only", () => {
    expect(parseCodeIndexEvent("push", push("refs/heads/main"))).toEqual({ repo: "acme/pay" });
    expect(parseCodeIndexEvent("push", push("refs/heads/feature"))).toBeNull();
    expect(parseCodeIndexEvent("push", push("refs/tags/main"))).toBeNull();
    expect(parseCodeIndexEvent("push", push("refs/heads/main", { deleted: true }))).toBeNull();
    expect(parseCodeIndexEvent("push", { ref: "refs/heads/main", repository: { full_name: "../x", default_branch: "main" } })).toBeNull();
  });

  it("re-reads which repositories may be indexed when the App's reach changes", () => {
    expect(parseCodeIndexEvent("installation", { action: "deleted" })).toEqual({ discover: true });
    expect(parseCodeIndexEvent("installation_repositories", { action: "removed" })).toEqual({ discover: true });
    expect(parseCodeIndexEvent("repository", { action: "renamed" })).toEqual({ discover: true });
    expect(parseCodeIndexEvent("repository", { action: "edited" })).toBeNull();
    expect(parseCodeIndexEvent("pull_request", { action: "opened" })).toBeNull();
  });
});

describe("parseMergedPullRequest", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const merged = {
    action: "closed",
    repository: { full_name: "Acme/Shop" },
    pull_request: { number: 42, html_url: "https://github.com/Acme/Shop/pull/42", merged: true, merge_commit_sha: SHA, merged_at: "2026-12-02T14:00:00Z" },
  };
  it("reads the merge commit", () => {
    expect(parseMergedPullRequest("pull_request", merged)).toEqual({ repo: "acme/shop", number: 42, url: "https://github.com/Acme/Shop/pull/42", mergeSha: SHA, mergedAt: new Date("2026-12-02T14:00:00Z") });
  });
  it("ignores PRs closed without merging, other actions and other events", () => {
    expect(parseMergedPullRequest("pull_request", { ...merged, pull_request: { ...merged.pull_request, merged: false } })).toBeNull();
    expect(parseMergedPullRequest("pull_request", { ...merged, action: "opened" })).toBeNull();
    expect(parseMergedPullRequest("issues", merged)).toBeNull();
    expect(parseMergedPullRequest("pull_request", "nonsense")).toBeNull();
  });
  it("is not an auto-review event, so one delivery is read by both parsers independently", () => {
    expect(parsePullRequestEvent("pull_request", merged)).toBeNull();
  });
});

describe("parseDeploymentStatus", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const event = (state: string, extra: Record<string, unknown> = {}) => ({
    action: "created",
    repository: { full_name: "acme/shop" },
    deployment: { id: 991, sha: SHA, environment: "production" },
    deployment_status: { state, environment: "production", environment_url: "https://shop.example.com", log_url: "https://github.com/acme/shop/actions/runs/1", ...extra },
  });
  const status = (state: string, extra?: Record<string, unknown>) => parseDeploymentStatus("deployment_status", event(state, extra))?.status;

  it("maps GitHub's states", () => {
    expect(status("pending")).toBe("queued");
    expect(status("in_progress")).toBe("in_progress");
    expect(status("success")).toBe("success");
    expect(status("failure")).toBe("failure");
    expect(status("error")).toBe("failure");
  });

  it("treats a failure that says it rolled back as a rollback", () => {
    expect(status("failure", { description: "Canary errors above threshold; rolled back" })).toBe("rolled_back");
  });

  it("keeps a success that mentions a rollback a success: it is the restored, older commit", () => {
    expect(status("success", { description: "Rollback to abc1234 complete" })).toBe("success");
    expect(status("success", { description: "Rolled back to abc123" })).toBe("success");
  });

  it("ignores inactive, which only means a newer deploy replaced this one", () => {
    expect(parseDeploymentStatus("deployment_status", event("inactive"))).toBeNull();
  });

  it("ignores other events", () => {
    expect(parseDeploymentStatus("deployment", event("success"))).toBeNull();
  });

  it("keeps the deployment id so later statuses update the same deploy, and only http(s) links", () => {
    const r = parseDeploymentStatus("deployment_status", event("success", { environment_url: "javascript:alert(1)", target_url: "https://vercel.com/acme/shop/abc" }));
    expect(r).toMatchObject({ repo: "acme/shop", sha: SHA, environment: "production", externalId: "github:991", url: "https://vercel.com/acme/shop/abc" });
  });
});
