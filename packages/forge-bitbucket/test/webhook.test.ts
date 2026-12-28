import { createHmac } from "node:crypto";
import { FakeHost } from "@gustwork/forge-conformance";
import { describe, expect, it } from "vitest";
import { BitbucketCloudClient, BitbucketDataCenterClient, ensureWebhook, expandCommit, HOOK_EVENTS, mayFix, parseCodeIndexEvent, parseFixTrigger, parseMergedPullRequest, parsePullRequestEvent, verifySignature } from "../src/index";
import { CLOUD_API, CLOUD_TOKEN, fakeBitbucketCloud, TOKEN_SCOPES } from "./fake-cloud";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BEFORE = "fedcba9876543210fedcba9876543210fedcba98";

/** A Bitbucket Cloud pull request payload, trimmed to what the parsers read (and a little more). */
const cloudPr = (over: Record<string, unknown> = {}) => ({
  actor: { type: "user", nickname: "priya", uuid: "{priya}" },
  repository: { type: "repository", full_name: "acme/api", name: "api" },
  pullrequest: {
    id: 7,
    title: "Add retries",
    state: "OPEN",
    draft: false,
    author: { type: "user", nickname: "priya" },
    source: { branch: { name: "feature/retries" }, commit: { hash: SHA.slice(0, 12) }, repository: { full_name: "acme/api" } },
    destination: { branch: { name: "main" }, commit: { hash: "aaaaaaaaaaaa" }, repository: { full_name: "acme/api" } },
    links: { html: { href: "https://bitbucket.org/acme/api/pull-requests/7" } },
    updated_on: "2026-12-01T10:00:00.000000+00:00",
    ...over,
  },
});

/** A Bitbucket Data Center pull request payload. */
const dcPr = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  eventKey: "pr:opened",
  date: "2026-12-01T10:00:00+0000",
  actor: { name: "priya", type: "NORMAL" },
  pullRequest: {
    id: 12,
    version: 0,
    title: "Add retries",
    state: "OPEN",
    draft: false,
    fromRef: { id: "refs/heads/feature/retries", displayId: "feature/retries", latestCommit: SHA, repository: { slug: "api", project: { key: "PAY" } } },
    toRef: { id: "refs/heads/main", displayId: "main", latestCommit: BEFORE, repository: { slug: "api", project: { key: "PAY" } } },
    author: { user: { name: "priya", type: "NORMAL" }, role: "AUTHOR" },
    links: { self: [{ href: "https://git.acme.com/projects/PAY/repos/api/pull-requests/12" }] },
    ...over,
  },
  ...extra,
});

describe("webhook signatures", () => {
  it("checks X-Hub-Signature, the HMAC both editions send", () => {
    const body = '{"a":1}';
    const sig = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(verifySignature("s3cret", body, sig)).toBe(true);
    expect(verifySignature("s3cret", Buffer.from(body), sig.toUpperCase().replace("SHA256", "sha256"))).toBe(true);
    expect(verifySignature("other", body, sig)).toBe(false);
    expect(verifySignature("s3cret", `${body} `, sig)).toBe(false);
    expect(verifySignature("s3cret", body, null)).toBe(false);
    expect(verifySignature("", body, sig)).toBe(false);
    expect(verifySignature("s3cret", body, "sha1=abc")).toBe(false);
  });
});

describe("pull request events", () => {
  it("reads a Cloud pull request opened or updated", () => {
    expect(parsePullRequestEvent("bitbucket", "pullrequest:created", cloudPr())).toEqual({
      action: "opened",
      repo: "acme/api",
      number: 7,
      draft: false,
      baseRef: "main",
      headRef: "feature/retries",
      headSha: SHA.slice(0, 12),
      fromFork: false,
      authorIsBot: false,
    });
    expect(parsePullRequestEvent("bitbucket", "pullrequest:updated", cloudPr({ draft: true }))).toMatchObject({ action: "synchronize", draft: true });
  });

  it("tells forks and access-token bots apart on Cloud", () => {
    const fork = cloudPr();
    fork.pullrequest.source.repository.full_name = "someone/api";
    expect(parsePullRequestEvent("bitbucket", "pullrequest:created", fork)?.fromFork).toBe(true);
    expect(parsePullRequestEvent("bitbucket", "pullrequest:created", cloudPr({ author: { type: "app_user", nickname: "token" } }))?.authorIsBot).toBe(true);
  });

  it("ignores other Cloud events, closed pull requests and unsafe repository names", () => {
    expect(parsePullRequestEvent("bitbucket", "pullrequest:fulfilled", cloudPr())).toBeNull();
    expect(parsePullRequestEvent("bitbucket", "pullrequest:updated", cloudPr({ state: "DECLINED" }))).toBeNull();
    expect(parsePullRequestEvent("bitbucket", "pullrequest:created", { ...cloudPr(), repository: { full_name: "acme/../x" }, pullrequest: { ...cloudPr().pullrequest, destination: { branch: { name: "main" }, repository: { full_name: "acme/../x" } } } })).toBeNull();
    // A Data Center event at a Cloud install means nothing.
    expect(parsePullRequestEvent("bitbucket", "pr:opened", dcPr())).toBeNull();
  });

  it("reads a Data Center pull request opened or pushed to, with the commit before the push", () => {
    expect(parsePullRequestEvent("bitbucket-dc", "pr:opened", dcPr())).toEqual({
      action: "opened",
      repo: "PAY/api",
      number: 12,
      draft: false,
      baseRef: "main",
      headRef: "feature/retries",
      headSha: SHA,
      before: undefined,
      fromFork: false,
      authorIsBot: false,
    });
    expect(parsePullRequestEvent("bitbucket-dc", "pr:from_ref_updated", dcPr({}, { previousFromHash: BEFORE }))).toMatchObject({ action: "synchronize", before: BEFORE });
    expect(parsePullRequestEvent("bitbucket-dc", "pr:opened", dcPr({ author: { user: { name: "ci", type: "SERVICE" } } }))?.authorIsBot).toBe(true);
    expect(parsePullRequestEvent("bitbucket-dc", "pr:merged", dcPr())).toBeNull();
  });
});

describe("merges", () => {
  it("reads a Cloud merge with its merge commit", () => {
    const merged = cloudPr({ state: "MERGED", merge_commit: { hash: "bbbbbbbbbbbb" } });
    expect(parseMergedPullRequest("bitbucket", "pullrequest:fulfilled", merged)).toEqual({
      repo: "acme/api",
      number: 7,
      url: "https://bitbucket.org/acme/api/pull-requests/7",
      mergeSha: "bbbbbbbbbbbb",
      mergedAt: new Date("2026-12-01T10:00:00Z"),
    });
    expect(parseMergedPullRequest("bitbucket", "pullrequest:rejected", merged)).toBeNull();
  });

  it("reads a Data Center merge, falling back to the head commit for a fast-forward", () => {
    const at = Date.parse("2026-12-01T11:00:00Z");
    expect(parseMergedPullRequest("bitbucket-dc", "pr:merged", dcPr({ state: "MERGED", closedDate: at, properties: { mergeCommit: { id: BEFORE } } }))).toMatchObject({ repo: "pay/api", number: 12, mergeSha: BEFORE, mergedAt: new Date(at) });
    expect(parseMergedPullRequest("bitbucket-dc", "pr:merged", dcPr({ state: "MERGED", closedDate: at }))?.mergeSha).toBe(SHA);
  });
});

describe("pushes for code search", () => {
  it("re-indexes after a push to a branch people work on, not an agent's or a deletion", () => {
    const push = (name: string | null) => ({ repository: { full_name: "acme/api" }, push: { changes: [{ new: name ? { type: "branch", name, target: { hash: SHA } } : null, old: { type: "branch", name: "x" } }] } });
    expect(parseCodeIndexEvent("bitbucket", "repo:push", push("main"))).toEqual({ repo: "acme/api" });
    expect(parseCodeIndexEvent("bitbucket", "repo:push", push("gustwork/fix-1"))).toBeNull();
    expect(parseCodeIndexEvent("bitbucket", "repo:push", push(null))).toBeNull();
    const refs = (type: string, displayId: string) => ({ repository: { slug: "api", project: { key: "PAY" } }, changes: [{ ref: { id: `refs/heads/${displayId}`, displayId, type: "BRANCH" }, type }] });
    expect(parseCodeIndexEvent("bitbucket-dc", "repo:refs_changed", refs("UPDATE", "main"))).toEqual({ repo: "PAY/api" });
    expect(parseCodeIndexEvent("bitbucket-dc", "repo:refs_changed", refs("DELETE", "main"))).toBeNull();
  });
});

describe("/gustwork fix on a pull request", () => {
  const cloud = (comment: Record<string, unknown> = {}, pr: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
    ...cloudPr(pr),
    comment: { id: 91, content: { raw: "/gustwork fix keep the old name" }, user: { type: "user", nickname: "priya", uuid: "{priya}" }, ...comment },
    ...over,
  });
  const dc = (comment: Record<string, unknown> = {}, pr: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    dcPr(pr, { eventKey: "pr:comment:added", comment: { id: 91, version: 0, text: "/gustwork fix keep the old name", author: { name: "priya", type: "NORMAL" }, ...comment }, ...extra });

  it("reads the comment on Cloud, with who to check", () => {
    expect(parseFixTrigger("bitbucket", "pullrequest:comment_created", cloud())).toEqual({
      trigger: { repo: "acme/api", pr: 7, sender: "priya", instructions: "keep the old name", comment: { id: "91", thread: "91" } },
      check: { user: "{priya}" },
    });
    // A comment on a line starts a thread too; an account id stands in for a missing uuid.
    const inline = parseFixTrigger("bitbucket", "pullrequest:comment_created", cloud({ content: { raw: "/gustwork fix" }, inline: { path: "a.txt", to: 2 } }, {}, { actor: { type: "user", display_name: "Priya K", account_id: "557058:abc" } }));
    expect(inline).toEqual({ trigger: { repo: "acme/api", pr: 7, sender: "Priya K", instructions: "", comment: { id: "91", thread: "91" } }, check: { user: "557058:abc" } });
  });

  it("ignores everything else on Cloud, and says why", () => {
    const parse = (payload: unknown, event = "pullrequest:comment_created") => parseFixTrigger("bitbucket", event, payload);
    expect(parse(cloud(), "pullrequest:comment_updated")).toEqual({ ignored: "event pullrequest:comment_updated" });
    expect(parse(cloud(), "pr:comment:added")).toEqual({ ignored: "event pr:comment:added" });
    expect(parse(cloud(), null as unknown as string)).toEqual({ ignored: "event " });
    expect(parse(null)).toEqual({ ignored: "no repository" });
    expect(parse(cloud({}, {}, { repository: { full_name: "acme/../x" }, pullrequest: { id: 7, state: "OPEN" } }))).toEqual({ ignored: "no repository" });
    expect(parse(cloud({}, { id: "7" }))).toEqual({ ignored: "not a pull request comment" });
    expect(parse(cloud({}, {}, { actor: { type: "app_user", uuid: "{bot}" } }))).toEqual({ ignored: "comment by a bot" });
    expect(parse(cloud({ user: { type: "app_user", uuid: "{bot}" } }))).toEqual({ ignored: "comment by a bot" });
    expect(parse(cloud({ parent: { id: 90 } }))).toEqual({ ignored: "a reply in a thread" });
    expect(parse(cloud({ content: { raw: "/gustwork plan" } }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parse(cloud({ content: { raw: "/gustwork fix-flaky" } }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parse(cloud({ content: { raw: "looks good" } }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parse(cloud({}, { state: "MERGED" }))).toEqual({ ignored: "the pull request is closed" });
    expect(parse(cloud({}, { state: "DECLINED" }))).toEqual({ ignored: "the pull request is closed" });
    expect(parse(cloud({}, {}, { actor: { type: "user", nickname: "priya" } }))).toEqual({ ignored: "the comment names no user" });
  });

  it("reads the comment on Data Center, with who to check", () => {
    expect(parseFixTrigger("bitbucket-dc", "pr:comment:added", dc())).toEqual({
      trigger: { repo: "PAY/api", pr: 12, sender: "priya", instructions: "keep the old name", comment: { id: "91", thread: "91" } },
      check: { user: "priya" },
    });
  });

  it("ignores everything else on Data Center, and says why", () => {
    const parse = (payload: unknown, event = "pr:comment:added") => parseFixTrigger("bitbucket-dc", event, payload);
    expect(parse(dc(), "pr:comment:edited")).toEqual({ ignored: "event pr:comment:edited" });
    expect(parse(dc(), "pullrequest:comment_created")).toEqual({ ignored: "event pullrequest:comment_created" });
    expect(parse({})).toEqual({ ignored: "no repository" });
    expect(parse(dc({}, { toRef: { repository: { slug: "..", project: { key: "PAY" } } } }))).toEqual({ ignored: "no repository" });
    expect(parse(dc({}, { id: 0 }))).toEqual({ ignored: "not a pull request comment" });
    expect(parse(dc({}, {}, { actor: { name: "gustwork", type: "SERVICE" } }))).toEqual({ ignored: "comment by a bot" });
    expect(parse(dc({ author: { name: "gustwork", type: "SERVICE" } }))).toEqual({ ignored: "comment by a bot" });
    expect(parse(dc({}, {}, { commentParentId: 90 }))).toEqual({ ignored: "a reply in a thread" });
    expect(parse(dc({ text: "/gustwork implement" }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parse(dc({ text: "thanks" }))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parse(dc({}, { state: "MERGED" }))).toEqual({ ignored: "the pull request is closed" });
    expect(parse(dc({}, { state: "DECLINED" }))).toEqual({ ignored: "the pull request is closed" });
    expect(parse(dc({}, {}, { actor: { displayName: "Priya", type: "NORMAL" } }))).toEqual({ ignored: "the comment names no user" });
  });

  it("subscribes each edition's webhook to pull request comments", () => {
    expect(HOOK_EVENTS.bitbucket).toContain("pullrequest:comment_created");
    expect(HOOK_EVENTS["bitbucket-dc"]).toContain("pr:comment:added");
  });
});

describe("who may have an agent push to a pull request", () => {
  const WEB = "https://git.acme.test/bitbucket";
  const EFFECTIVE = "/users?filter=priya&permission=REPO_WRITE&permission.projectKey=PAY&permission.repositorySlug=api&limit=100";
  const DIRECT = "/projects/PAY/repos/api/permissions/users?filter=priya&limit=100";
  const dc = (routes: Record<string, unknown>, seen: string[] = []) =>
    new BitbucketDataCenterClient({
      token: "t",
      web: WEB,
      retry: { retries: 0 },
      fetch: (async (url: string) => {
        const key = url.replace(`${WEB}/rest/api/latest`, "");
        seen.push(key);
        if (!(key in routes)) return new Response('{"errors":[{"message":"You are not permitted to access this resource"}]}', { status: 401 });
        return new Response(JSON.stringify(routes[key]), { status: 200 });
      }) as typeof fetch,
    });
  const priya = { name: "priya", slug: "priya", active: true, type: "NORMAL" };

  it("Data Center: allows a person the server lists with write access by any route", async () => {
    const seen: string[] = [];
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [priya], isLastPage: true } }, seen), "PAY/api", "priya")).toBe(true);
    expect(seen).toEqual([EFFECTIVE]);
    // When that listing can't be read, a grant on the repository itself still counts.
    expect(await mayFix(dc({ [DIRECT]: { values: [{ user: priya, permission: "REPO_WRITE" }] } }), "PAY/api", "priya")).toBe(true);
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [] }, [DIRECT]: { values: [{ user: priya, permission: "REPO_ADMIN" }] } }), "PAY/api", "priya")).toBe(true);
  });

  it("Data Center: refuses a reader, a namesake and a deactivated account", async () => {
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [] }, [DIRECT]: { values: [{ user: priya, permission: "REPO_READ" }] } }), "PAY/api", "priya")).toBe(false);
    // The filter matches part of a name: only the exact username counts.
    const other = { ...priya, name: "priya.k", slug: "priya.k" };
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [other] }, [DIRECT]: { values: [{ user: other, permission: "REPO_ADMIN" }] } }), "PAY/api", "priya")).toBe(false);
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [{ ...priya, active: false }] }, [DIRECT]: { values: [] } }), "PAY/api", "priya")).toBe(false);
    expect(await mayFix(dc({ [EFFECTIVE]: { values: [priya] } }), "PAY/api", "")).toBe(false);
  });

  it("Data Center: says no when the server won't say", async () => {
    expect(await mayFix(dc({}), "PAY/api", "priya")).toBe(false);
    const offline = new BitbucketDataCenterClient({ token: "t", web: WEB, retry: { retries: 0 }, fetch: (async () => Promise.reject(new Error("offline"))) as typeof fetch });
    expect(await mayFix(offline, "PAY/api", "priya")).toBe(false);
    const garbled = new BitbucketDataCenterClient({ token: "t", web: WEB, retry: { retries: 0 }, fetch: (async () => new Response("<html>", { status: 200 })) as typeof fetch });
    expect(await mayFix(garbled, "PAY/api", "priya")).toBe(false);
  });

  /** Bitbucket Cloud answering only `routes`, and 403 to everything else. */
  const cloud = (routes: Record<string, unknown>) =>
    new BitbucketCloudClient({
      token: "t",
      api: "https://api.test/2.0",
      retry: { retries: 0 },
      fetch: (async (url: string) => {
        const key = url.replace("https://api.test/2.0", "");
        return key in routes ? Response.json(routes[key]) : new Response("{}", { status: 403 });
      }) as typeof fetch,
    });

  it("Cloud: allows only people with write access, by any route Bitbucket grants it", async () => {
    // Access through a group, the project or the workspace shows only in the workspace's listing.
    const listing = `/workspaces/acme/permissions/repositories/api?q=${encodeURIComponent('user.uuid="{priya}"')}`;
    expect(await mayFix(cloud({ [listing]: { values: [{ permission: "write" }] } }), "acme/api", "{priya}")).toBe(true);
    expect(await mayFix(cloud({ [listing]: { values: [{ permission: "read" }] } }), "acme/api", "{priya}")).toBe(false);
    expect(await mayFix(cloud({ [listing]: { values: [] } }), "acme/api", "{priya}")).toBe(false);
    const byAccount = `/workspaces/acme/permissions/repositories/api?q=${encodeURIComponent('user.account_id="557058:abc"')}`;
    expect(await mayFix(cloud({ [byAccount]: { values: [{ permission: "admin" }] } }), "acme/api", "557058:abc")).toBe(true);
    // When the listing can't be read, a direct grant still counts.
    const direct = "/repositories/acme/api/permissions-config/users/%7Bpriya%7D";
    expect(await mayFix(cloud({ [direct]: { permission: "write" } }), "acme/api", "{priya}")).toBe(true);
    expect(await mayFix(cloud({ [direct]: { permission: "read" } }), "acme/api", "{priya}")).toBe(false);
  });

  it("Cloud: tells \"Bitbucket won't say\" from no, as it is for every access token (gustwork#393)", async () => {
    const host = new FakeHost();
    host.repo("acme/api", { "README.md": "# Demo\n" });
    const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, api: CLOUD_API, fetch: fakeBitbucketCloud(host, { scopes: [...TOKEN_SCOPES, "account", "repository:admin"] }) });
    expect(await mayFix(client, "acme/api", "{priya}")).toBeNull();
    // An outage proves nothing about the token.
    const offline = new BitbucketCloudClient({ token: "t", retry: { retries: 0 }, fetch: (async () => Promise.reject(new Error("offline"))) as typeof fetch });
    expect(await mayFix(offline, "acme/api", "{priya}")).toBe(false);
  });
});

describe("asking Bitbucket", () => {
  const client = (routes: Record<string, unknown>, sent: { method: string; url: string; body?: unknown }[] = []) =>
    new BitbucketCloudClient({
      token: "t",
      api: "https://api.test/2.0",
      fetch: (async (url: string, init: RequestInit = {}) => {
        const key = `${init.method ?? "GET"} ${url.replace("https://api.test/2.0", "")}`;
        sent.push({ method: init.method ?? "GET", url: key, body: init.body ? JSON.parse(String(init.body)) : undefined });
        if (!(key in routes)) return new Response('{"type":"error","error":{"message":"Not found"}}', { status: 404 });
        return new Response(JSON.stringify(routes[key]), { status: 200 });
      }) as typeof fetch,
    });

  it("expands a short commit hash, and keeps it when Bitbucket can't", async () => {
    expect(await expandCommit(client({ "GET /repositories/acme/api/commit/0123456789ab": { hash: SHA } }), "acme/api", "0123456789ab")).toBe(SHA);
    expect(await expandCommit(client({}), "acme/api", "0123456789ab")).toBe("0123456789ab");
  });

  it("adds a webhook with a secret and the events Gustwork reads, or rewrites the one it added", async () => {
    const sent: { method: string; url: string; body?: unknown }[] = [];
    expect(await ensureWebhook(client({ "GET /repositories/acme/api/hooks?pagelen=100": { values: [] }, "POST /repositories/acme/api/hooks": {} }, sent), "acme/api", "https://gw.acme.com/api/webhooks/bitbucket", "s")).toBe("created");
    expect(sent.at(-1)?.body).toEqual({ description: "Gustwork", url: "https://gw.acme.com/api/webhooks/bitbucket", active: true, secret: "s", events: HOOK_EVENTS.bitbucket });
    const again = client({ "GET /repositories/acme/api/hooks?pagelen=100": { values: [{ uuid: "{h1}", url: "https://gw.acme.com/api/webhooks/bitbucket" }] }, "PUT /repositories/acme/api/hooks/%7Bh1%7D": {} });
    expect(await ensureWebhook(again, "acme/api", "https://gw.acme.com/api/webhooks/bitbucket", "s")).toBe("updated");
  });

  it("adds and rewrites it with the scopes the docs ask for, on a Bitbucket that wants a scope for every event (gustwork#393)", async () => {
    const host = new FakeHost();
    host.repo("acme/api", { "README.md": "# Demo\n" });
    const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, api: CLOUD_API, fetch: fakeBitbucketCloud(host, { scopes: TOKEN_SCOPES }) });
    expect(await ensureWebhook(client, "acme/api", "https://gw.acme.com/api/webhooks/bitbucket", "s")).toBe("created");
    expect(await ensureWebhook(client, "acme/api", "https://gw.acme.com/api/webhooks/bitbucket", "s")).toBe("updated");
    expect(await client.all("acme/api", "/repositories/acme/api/hooks")).toMatchObject([{ url: "https://gw.acme.com/api/webhooks/bitbucket", events: HOOK_EVENTS.bitbucket }]);
  });
});
