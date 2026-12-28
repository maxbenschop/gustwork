import { describe, expect, it } from "vitest";
import { AzureDevOpsClient } from "../src/client";
import { ensureWebhooks, HOOK_EVENTS, mayFix, mayStartWork, parseCodeIndexEvent, parseCompletedPullRequest, parseFixTrigger, parseIssueTrigger, parsePullRequestEvent, repoFromRemote, verifyWebhookAuth } from "../src/webhook";

const SHA = "a".repeat(40);
const MERGE = "b".repeat(40);
const repository = { id: "r1", name: "api", remoteUrl: "https://acme@dev.azure.com/acme/Payments/_git/api", defaultBranch: "refs/heads/main" };
const pr = (over: Record<string, unknown> = {}) => ({
  pullRequestId: 7,
  status: "active",
  isDraft: false,
  sourceRefName: "refs/heads/feature/x",
  targetRefName: "refs/heads/main",
  lastMergeSourceCommit: { commitId: SHA.toUpperCase() },
  createdBy: { displayName: "Priya Patel", uniqueName: "priya@acme.com", descriptor: "aad.abc" },
  repository,
  ...over,
});

describe("verifyWebhookAuth", () => {
  const basic = (v: string) => `Basic ${Buffer.from(v).toString("base64")}`;
  it("accepts the secret as the basic password and nothing else", () => {
    expect(verifyWebhookAuth("s3cret", basic("gustwork:s3cret"))).toBe(true);
    expect(verifyWebhookAuth("s3cret", basic("anyone:s3cret"))).toBe(true);
    expect(verifyWebhookAuth("s3cret", basic("gustwork:wrong"))).toBe(false);
    expect(verifyWebhookAuth("s3cret", basic("s3cret"))).toBe(false);
    expect(verifyWebhookAuth("s3cret", "Bearer s3cret")).toBe(false);
    expect(verifyWebhookAuth("s3cret", null)).toBe(false);
    expect(verifyWebhookAuth("", basic("gustwork:"))).toBe(false);
  });
});

describe("repoFromRemote", () => {
  it("reads dev.azure.com and server addresses", () => {
    expect(repoFromRemote("https://acme@dev.azure.com/acme/Payments/_git/api")).toEqual({ web: "https://dev.azure.com", repo: "acme/Payments/api" });
    expect(repoFromRemote("https://ado.acme.com/tfs/DefaultCollection/Payments/_git/api")).toEqual({ web: "https://ado.acme.com/tfs", repo: "DefaultCollection/Payments/api" });
    expect(repoFromRemote("https://dev.azure.com/acme/My%20Project/_git/api")).toBeNull();
    expect(repoFromRemote("https://dev.azure.com/acme/_git/api")).toBeNull();
    expect(repoFromRemote("not a url")).toBeNull();
  });

  it("reads organizations still on *.visualstudio.com addresses as dev.azure.com ones", () => {
    const want = { web: "https://dev.azure.com", repo: "fabrikam/Fabrikam/api" };
    expect(repoFromRemote("https://fabrikam.visualstudio.com/DefaultCollection/Fabrikam/_git/api")).toEqual(want);
    expect(repoFromRemote("https://fabrikam.visualstudio.com/Fabrikam/_git/api")).toEqual(want);
    expect(repoFromRemote("https://fabrikam@fabrikam.visualstudio.com/defaultcollection/Fabrikam/_git/api")).toEqual(want);
  });
});

describe("pull request events", () => {
  it("opens a review on creation and re-reviews on update", () => {
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.created", resource: pr() })).toEqual({
      action: "opened",
      repo: "acme/Payments/api",
      number: 7,
      draft: false,
      baseRef: "main",
      headRef: "feature/x",
      headSha: SHA,
      fromFork: false,
      authorIsBot: false,
    });
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.updated", resource: pr({ isDraft: true }) })).toMatchObject({ action: "synchronize", draft: true });
  });
  it("ignores abandoned pull requests, other events and bad payloads", () => {
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.updated", resource: pr({ status: "abandoned" }) })).toBeNull();
    expect(parsePullRequestEvent({ eventType: "git.push", resource: pr() })).toBeNull();
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.created", resource: pr({ lastMergeSourceCommit: { commitId: "nope" } }) })).toBeNull();
    expect(parsePullRequestEvent(null)).toBeNull();
  });
  it("knows the build service and service principals are not people", () => {
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.created", resource: pr({ createdBy: { displayName: "Payments Build Service (acme)", uniqueName: "Build\\1234" } }) })?.authorIsBot).toBe(true);
    expect(parsePullRequestEvent({ eventType: "git.pullrequest.created", resource: pr({ createdBy: { displayName: "gustwork", descriptor: "aadsp.xyz" } }) })?.authorIsBot).toBe(true);
  });
  it("records a completed pull request's merge", () => {
    const done = parseCompletedPullRequest({ eventType: "git.pullrequest.updated", resource: pr({ status: "completed", lastMergeCommit: { commitId: MERGE }, closedDate: "2026-11-02T10:00:00Z" }) });
    expect(done).toEqual({ repo: "acme/payments/api", number: 7, url: "https://dev.azure.com/acme/Payments/_git/api/pullrequest/7", mergeSha: MERGE, mergedAt: new Date("2026-11-02T10:00:00Z") });
    expect(parseCompletedPullRequest({ eventType: "git.pullrequest.updated", resource: pr() })).toBeNull();
  });
});

describe("parseCodeIndexEvent", () => {
  it("re-indexes on a push to the default branch only", () => {
    const push = (name: string, newObjectId = SHA) => ({ eventType: "git.push", resource: { repository, refUpdates: [{ name, newObjectId }] } });
    expect(parseCodeIndexEvent(push("refs/heads/main"))).toEqual({ repo: "acme/Payments/api" });
    expect(parseCodeIndexEvent(push("refs/heads/feature"))).toBeNull();
    expect(parseCodeIndexEvent(push("refs/heads/main", "0".repeat(40)))).toBeNull();
  });
});

describe("parseIssueTrigger", () => {
  const fields = (over: Record<string, unknown> = {}) => ({
    "System.TeamProject": "Payments",
    "System.State": "New",
    "System.Title": "Retry failed payouts",
    "System.Description": "<div>Payouts that fail <b>should</b> retry.</div><div>Twice &amp; then alert.</div>",
    "System.ChangedBy": "Priya Patel <priya@acme.com>",
    "System.Tags": "backend; gustwork",
    ...over,
  });
  const created = (over: Record<string, unknown> = {}) => ({ eventType: "workitem.created", resource: { id: 5, rev: 1, url: "https://dev.azure.com/acme/_apis/wit/workItems/5", fields: fields(over) } });

  it("starts a plan when a work item is created with the gustwork tag", () => {
    const t = parseIssueTrigger(created());
    expect(t).toEqual({
      trigger: {
        command: "plan",
        instructions: "",
        sender: "Priya Patel",
        issue: { tracker: "azure-devops", repo: "acme/Payments", number: 5, url: "https://dev.azure.com/acme/Payments/_workitems/edit/5", title: "Retry failed payouts", body: "Payouts that fail should retry.\nTwice & then alert." },
      },
      project: "acme/Payments",
      check: { workItem: 5, rev: 1 },
    });
  });

  it("starts work when the tag is added, not when it was already there", () => {
    const updated = (oldValue: string, newValue: string) => ({
      eventType: "workitem.updated",
      resource: { workItemId: 5, rev: 4, url: "https://dev.azure.com/acme/_apis/wit/workItems/5/updates/4", fields: { "System.Tags": { oldValue, newValue } }, revision: { id: 5, rev: 4, url: "https://dev.azure.com/acme/Payments/_apis/wit/workItems/5/revisions/4", fields: fields({ "System.Tags": newValue }) } },
    });
    expect(parseIssueTrigger(updated("backend", "backend; Gustwork"))).toMatchObject({ trigger: { command: "plan" }, check: { workItem: 5, rev: 4 } });
    expect(parseIssueTrigger(updated("gustwork", "gustwork; backend"))).toEqual({ ignored: 'tag "backend"' });
    expect(parseIssueTrigger(updated("", "gustwork:flaky"))).toMatchObject({ trigger: { command: "fix-flaky" } });
  });

  it("reads a /gustwork command from a comment", () => {
    const commented = (history: string) => ({ eventType: "workitem.commented", resource: { id: 5, rev: 6, url: "https://dev.azure.com/acme/_apis/wit/workItems/5", fields: fields({ "System.History": history }) } });
    expect(parseIssueTrigger(commented("<div>/gustwork implement</div>"))).toMatchObject({ trigger: { command: "implement" }, check: { workItem: 5, rev: 6 } });
    expect(parseIssueTrigger(commented("<div>looks good</div>"))).toEqual({ ignored: "no /gustwork command" });
  });

  it("ignores closed work items and other events", () => {
    expect(parseIssueTrigger(created({ "System.State": "Closed" }))).toEqual({ ignored: "the work item is closed" });
    expect(parseIssueTrigger(created({ "System.Tags": "backend" }))).toEqual({ ignored: 'tag "backend"' });
    expect(parseIssueTrigger({ eventType: "git.push" })).toEqual({ ignored: "event git.push" });
  });

  it("finds the organization on a server", () => {
    const t = parseIssueTrigger({ eventType: "workitem.created", resource: { id: 9, rev: 1, url: "https://ado.acme.com/tfs/DefaultCollection/_apis/wit/workItems/9", fields: fields() } });
    expect(t).toMatchObject({ project: "DefaultCollection/Payments", trigger: { issue: { url: "https://ado.acme.com/tfs/DefaultCollection/Payments/_workitems/edit/9" } } });
  });

  it("finds the organization of one still on a *.visualstudio.com address", () => {
    const at = (url: string) => parseIssueTrigger({ eventType: "workitem.created", resource: { id: 5, rev: 1, url, fields: fields() } });
    const want = { project: "fabrikam/Payments", trigger: { issue: { url: "https://dev.azure.com/fabrikam/Payments/_workitems/edit/5" } } };
    expect(at("https://fabrikam.visualstudio.com/DefaultCollection/_apis/wit/workItems/5")).toMatchObject(want);
    expect(at("https://fabrikam.visualstudio.com/_apis/wit/workItems/5")).toMatchObject(want);
    expect(at("https://fabrikam.visualstudio.com/DefaultCollection/Payments/_apis/wit/workItems/5")).toMatchObject(want);
  });
});

describe("mayStartWork", () => {
  const GROUP = "Microsoft.TeamFoundation.Identity;S-1-9-1551374245-1";
  function client(opts: { changedBy?: string; active?: boolean; memberOf?: string[] }) {
    const asked: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      asked.push(url.pathname + url.search);
      if (url.pathname.endsWith("/connectionData")) return Response.json({ authenticatedUser: { id: "ME" } });
      if (url.pathname.includes("/revisions/")) return Response.json({ fields: { "System.ChangedBy": { id: opts.changedBy ?? "person" } } });
      if (url.searchParams.get("identityIds")) return Response.json({ value: [{ isActive: opts.active ?? true, memberOf: opts.memberOf ?? [] }] });
      if (url.searchParams.get("filterValue") === "[Payments]\\Contributors") return Response.json({ value: [{ descriptor: GROUP }] });
      return Response.json({ value: [] });
    }) as typeof globalThis.fetch;
    return { asked, client: new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch }) };
  }
  const check = { workItem: 5, rev: 2 };

  it("lets the project's contributors start work, asking Azure DevOps who made the change", async () => {
    const c = client({ memberOf: [GROUP.toUpperCase()] });
    expect(await mayStartWork(c.client, "acme/Payments", check)).toBe(true);
    expect(c.asked[0]).toBe("/acme/Payments/_apis/wit/workItems/5/revisions/2?api-version=7.1");
    expect(c.asked.some((a) => a.startsWith("/acme/_apis/identities?identityIds=person&queryMembership=Expanded"))).toBe(true);
  });
  it("refuses stakeholders, inactive people and Gustwork itself", async () => {
    expect(await mayStartWork(client({ memberOf: [] }).client, "acme/Payments", check)).toBe(false);
    expect(await mayStartWork(client({ memberOf: [GROUP], active: false }).client, "acme/Payments", check)).toBe(false);
    expect(await mayStartWork(client({ memberOf: [GROUP], changedBy: "me" }).client, "acme/Payments", check)).toBe(false);
  });
});

describe("parseFixTrigger", () => {
  const THREADS = "https://dev.azure.com/acme/_apis/git/repositories/r1/pullRequests/7/threads/12";
  const comment = (over: Record<string, unknown> = {}) => ({
    id: 3,
    parentCommentId: 1,
    author: { id: "person", displayName: "Priya Patel", uniqueName: "priya@acme.com", descriptor: "aad.abc" },
    content: "/gustwork fix keep the old name as an alias",
    commentType: "text",
    _links: { self: { href: `${THREADS}/comments/3` }, threads: { href: THREADS } },
    ...over,
  });
  const commented = (c: Record<string, unknown> = comment(), pullRequest: Record<string, unknown> = pr()) => ({ eventType: "ms.vss-code.git-pullrequest-comment-event", resource: { comment: c, pullRequest } });

  it("reads /gustwork fix from a comment on an active pull request", () => {
    expect(parseFixTrigger(commented())).toEqual({
      trigger: { repo: "acme/Payments/api", pr: 7, sender: "Priya Patel", instructions: "keep the old name as an alias", comment: { id: "3", thread: "12" } },
      check: { pr: 7, thread: 12, comment: 3 },
    });
    expect(parseFixTrigger(commented(comment({ content: "/gustwork fix" })))).toMatchObject({ trigger: { instructions: "" } });
  });

  it("finds the thread in the comment's own address when the thread's is missing", () => {
    expect(parseFixTrigger(commented(comment({ _links: { self: { href: `${THREADS}/comments/3` } } })))).toMatchObject({ check: { pr: 7, thread: 12, comment: 3 } });
    expect(parseFixTrigger(commented(comment({ _links: {} })))).toEqual({ ignored: "not a pull request comment" });
  });

  it("ignores other events and payloads that aren't a pull request comment", () => {
    expect(parseFixTrigger({ eventType: "git.pullrequest.updated", resource: pr() })).toEqual({ ignored: "event git.pullrequest.updated" });
    expect(parseFixTrigger(null)).toEqual({ ignored: "event unknown" });
    expect(parseFixTrigger(commented(comment(), pr({ repository: { remoteUrl: "not a url" } })))).toEqual({ ignored: "not a pull request comment" });
    expect(parseFixTrigger(commented(comment(), pr({ pullRequestId: "7" })))).toEqual({ ignored: "not a pull request comment" });
    expect(parseFixTrigger(commented(comment({ id: 0 })))).toEqual({ ignored: "not a pull request comment" });
  });

  it("ignores deleted comments and the system's own", () => {
    expect(parseFixTrigger(commented(comment({ isDeleted: true })))).toEqual({ ignored: "a deleted comment" });
    expect(parseFixTrigger(commented(comment({ commentType: "system" })))).toEqual({ ignored: "not a person's comment" });
  });

  it("ignores Gustwork's own identity and other bots", () => {
    expect(parseFixTrigger(commented(comment({ author: { id: "me", displayName: "gustwork", descriptor: "aadsp.xyz" } })))).toEqual({ ignored: "comment by a bot" });
    expect(parseFixTrigger(commented(comment({ author: { displayName: "Payments Build Service (acme)", uniqueName: "Build\\1234" } })))).toEqual({ ignored: "comment by a bot" });
  });

  it("ignores comments without the command", () => {
    expect(parseFixTrigger(commented(comment({ content: "looks good" })))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger(commented(comment({ content: "please /gustwork fix" })))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger(commented(comment({ content: "/gustwork plan" })))).toEqual({ ignored: "no /gustwork fix command" });
    expect(parseFixTrigger(commented(comment({ content: undefined })))).toEqual({ ignored: "no /gustwork fix command" });
  });

  it("ignores pull requests that aren't active", () => {
    expect(parseFixTrigger(commented(comment(), pr({ status: "completed" })))).toEqual({ ignored: "the pull request is closed" });
    expect(parseFixTrigger(commented(comment(), pr({ status: "abandoned" })))).toEqual({ ignored: "the pull request is closed" });
  });

  it("ignores a comment that names nobody", () => {
    expect(parseFixTrigger(commented(comment({ author: { id: "person" } })))).toEqual({ ignored: "the comment names no user" });
  });
});

describe("mayFix", () => {
  const GROUP = "Microsoft.TeamFoundation.Identity;S-1-9-1551374245-1";
  function client(opts: { author?: string; content?: string; deleted?: boolean; active?: boolean; memberOf?: string[]; fail?: "comment" | "identity" | "network" }) {
    const asked: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      asked.push(url.pathname + url.search);
      if (opts.fail === "network") throw new Error("connection reset");
      if (url.pathname.endsWith("/connectionData")) return Response.json({ authenticatedUser: { id: "ME" } });
      if (url.pathname.includes("/threads/")) {
        if (opts.fail === "comment") return Response.json({ message: "TF401180: The requested pull request was not found." }, { status: 404 });
        return Response.json({ id: 3, content: opts.content ?? "/gustwork fix", isDeleted: opts.deleted, author: { id: opts.author ?? "person", displayName: "Priya Patel" } });
      }
      if (opts.fail === "identity") return Response.json({ message: "nope" }, { status: 403 });
      if (url.searchParams.get("identityIds")) return Response.json({ value: [{ isActive: opts.active ?? true, memberOf: opts.memberOf ?? [] }] });
      if (url.searchParams.get("filterValue") === "[Payments]\\Contributors") return Response.json({ value: [{ descriptor: GROUP }] });
      return Response.json({ value: [] });
    }) as typeof globalThis.fetch;
    return { asked, client: new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch, retry: { retries: 0 } }) };
  }
  const check = { pr: 7, thread: 12, comment: 3 };
  const repo = "acme/Payments/api";

  it("lets the project's contributors have feedback addressed, asking Azure DevOps who wrote the comment", async () => {
    const c = client({ memberOf: [GROUP.toUpperCase()] });
    expect(await mayFix(c.client, repo, check)).toBe(true);
    expect(c.asked[0]).toBe("/acme/Payments/_apis/git/repositories/api/pullrequests/7/threads/12/comments/3?api-version=7.1");
    expect(c.asked.some((a) => a.startsWith("/acme/_apis/identities?identityIds=person&queryMembership=Expanded"))).toBe(true);
  });

  it("refuses stakeholders, inactive people and Gustwork itself", async () => {
    expect(await mayFix(client({ memberOf: [] }).client, repo, check)).toBe(false);
    expect(await mayFix(client({ memberOf: [GROUP], active: false }).client, repo, check)).toBe(false);
    expect(await mayFix(client({ memberOf: [GROUP], author: "me" }).client, repo, check)).toBe(false);
  });

  it("refuses a comment that was deleted or no longer asks for it", async () => {
    expect(await mayFix(client({ memberOf: [GROUP], deleted: true }).client, repo, check)).toBe(false);
    expect(await mayFix(client({ memberOf: [GROUP], content: "never mind" }).client, repo, check)).toBe(false);
  });

  it("refuses when Azure DevOps won't say", async () => {
    expect(await mayFix(client({ memberOf: [GROUP], fail: "comment" }).client, repo, check)).toBe(false);
    expect(await mayFix(client({ memberOf: [GROUP], fail: "identity" }).client, repo, check)).toBe(false);
    expect(await mayFix(client({ memberOf: [GROUP], fail: "network" }).client, repo, check)).toBe(false);
  });

  it("asks nothing for a check that names no comment", async () => {
    const c = client({ memberOf: [GROUP] });
    expect(await mayFix(c.client, repo, { pr: 7, thread: 0, comment: 3 })).toBe(false);
    expect(c.asked).toEqual([]);
  });
});

describe("ensureWebhooks", () => {
  it("subscribes to comments on the repository's pull requests", async () => {
    expect(HOOK_EVENTS.map((e) => e.eventType)).toContain("ms.vss-code.git-pullrequest-comment-event");
    const sent: Record<string, unknown>[] = [];
    const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (init.method === "POST") {
        sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ id: "s" });
      }
      if (url.pathname.endsWith("/hooks/subscriptions")) return Response.json({ value: [] });
      return Response.json({ id: "r1", project: { id: "p1" } });
    }) as typeof globalThis.fetch;
    const out = await ensureWebhooks(new AzureDevOpsClient({ organization: "acme", auth: { kind: "pat", token: "x" }, fetch }), "acme/Payments/api", "https://gw.acme.com/api/webhooks/azure-devops", "s3cret");
    expect(out).toEqual({ created: HOOK_EVENTS.length, updated: 0 });
    expect(sent.find((b) => b.eventType === "ms.vss-code.git-pullrequest-comment-event")).toMatchObject({ resourceVersion: "2.0", publisherInputs: { projectId: "p1", repository: "r1" } });
    expect(sent.find((b) => b.eventType === "git.push")).toMatchObject({ resourceVersion: "1.0" });
  });
});
