import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { adfToText, jiraConfig, JiraTracker, markdownToAdf, parseJiraWebhook, pickTransition, verifyJiraSignature } from "../src/index";

const NOW = 1_800_000_000_000;
const person = { accountId: "acc-1", displayName: "Sam Lee", accountType: "atlassian" };

const updated = (from: string, to: string, extra: Record<string, unknown> = {}) => ({
  webhookEvent: "jira:issue_updated",
  timestamp: NOW,
  user: person,
  issue: { id: "10001", key: "PAY-4", fields: { labels: to.split(" ") } },
  changelog: { items: [{ field: "labels", fromString: from, toString: to }] },
  ...extra,
});

const commented = (body: unknown, author: Record<string, unknown> = person) => ({
  webhookEvent: "comment_created",
  timestamp: NOW,
  issue: { id: "10001", key: "PAY-4" },
  comment: { body, author },
});

describe("parseJiraWebhook", () => {
  it("starts a plan when the gustwork label is added", () => {
    expect(parseJiraWebhook(updated("bug", "bug gustwork"), { now: NOW })).toEqual({
      trigger: { issueId: "10001", command: "plan", instructions: "", sender: "Sam Lee", senderId: "acc-1" },
    });
  });

  it("starts the flaky fixer for gustwork:flaky, also on a new issue", () => {
    expect(parseJiraWebhook(updated("", "gustwork:flaky"), { now: NOW })).toMatchObject({ trigger: { command: "fix-flaky" } });
    expect(
      parseJiraWebhook({ webhookEvent: "jira:issue_created", timestamp: NOW, user: person, issue: { id: "10001", key: "PAY-4", fields: { labels: ["gustwork:flaky"] } } }, { now: NOW }),
    ).toMatchObject({ trigger: { command: "fix-flaky" } });
  });

  it("ignores updates that keep an existing label or don't touch labels", () => {
    expect(parseJiraWebhook(updated("gustwork", "gustwork bug"), { now: NOW })).toEqual({ ignored: "no gustwork label added" });
    expect(parseJiraWebhook({ ...updated("", "gustwork"), changelog: { items: [{ field: "summary" }] } }, { now: NOW })).toEqual({ ignored: "labels did not change" });
  });

  it("starts work from /gustwork comments, plain or in ADF", () => {
    expect(parseJiraWebhook(commented("/gustwork fix-flaky see CI run 42"), { now: NOW })).toMatchObject({ trigger: { command: "fix-flaky", instructions: "see CI run 42" } });
    const adf = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "/gustwork implement" }] }] };
    expect(parseJiraWebhook(commented(adf), { now: NOW })).toMatchObject({ trigger: { command: "implement" } });
    expect(parseJiraWebhook(commented("nice"), { now: NOW })).toEqual({ ignored: "no /gustwork command" });
  });

  it("only lets people with an Atlassian account start work, never Gustwork's account", () => {
    expect(parseJiraWebhook(commented("/gustwork plan", { ...person, accountType: "app" }), { now: NOW })).toEqual({ ignored: "not done by a person" });
    expect(parseJiraWebhook(commented("/gustwork plan", { ...person, accountType: "customer" }), { now: NOW })).toEqual({ ignored: "not done by a person" });
    expect(parseJiraWebhook(commented("/gustwork plan"), { now: NOW, selfId: "acc-1" })).toEqual({ ignored: "done by Gustwork" });
    // The comment's author counts, not whoever the event's `user` says.
    expect(parseJiraWebhook({ ...commented("/gustwork plan", { ...person, accountType: "app" }), user: person }, { now: NOW })).toEqual({ ignored: "not done by a person" });
  });

  it("refuses old or undated deliveries", () => {
    expect(parseJiraWebhook(updated("", "gustwork"), { now: NOW - 10 * 60_000 })).toHaveProperty("ignored");
    expect(parseJiraWebhook({ ...updated("", "gustwork"), timestamp: undefined }, { now: NOW })).toHaveProperty("ignored");
  });
});

describe("verifyJiraSignature", () => {
  it("accepts only sha256=<HMAC of the exact body>", () => {
    const body = '{"a":1}';
    const sig = createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifyJiraSignature("s3cret", body, `sha256=${sig}`)).toBe(true);
    expect(verifyJiraSignature("s3cret", body, sig)).toBe(false);
    expect(verifyJiraSignature("s3cret", body, `sha1=${sig}`)).toBe(false);
    expect(verifyJiraSignature("s3cret", '{"a":2}', `sha256=${sig}`)).toBe(false);
    expect(verifyJiraSignature("s3cret", body, undefined)).toBe(false);
  });
});

describe("jiraConfig", () => {
  it("needs every setting and an https site", () => {
    const all = { GUSTWORK_JIRA_URL: "https://acme.atlassian.net/", GUSTWORK_JIRA_EMAIL: "gustwork@acme.com", GUSTWORK_JIRA_API_TOKEN: "t", GUSTWORK_JIRA_WEBHOOK_SECRET: "s" };
    expect(jiraConfig(all)).toEqual({ url: "https://acme.atlassian.net", email: "gustwork@acme.com", apiToken: "t", webhookSecret: "s" });
    expect(jiraConfig({ ...all, GUSTWORK_JIRA_URL: "http://acme.atlassian.net" })).toBeNull();
    expect(jiraConfig({ ...all, GUSTWORK_JIRA_WEBHOOK_SECRET: "" })).toBeNull();
  });
});

describe("ADF", () => {
  it("reads descriptions as text", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Fails " }, { type: "mention", attrs: { text: "@sam" } }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "on CI" }] }] }] },
      ],
    };
    expect(adfToText(doc)).toBe("Fails @sam\n\n- on CI");
    expect(adfToText(null)).toBe("");
  });

  it("writes Gustwork's comments: links, bold, code and lists, without Markdown escapes", () => {
    const adf = markdownToAdf("Gustwork wrote a plan: **[Fix \\*the\\* flake](https://h.acme.com/s/1)**.\n\nComment `/gustwork implement` here.\n\n- https://github.com/a/b/pull/1");
    expect(adf.content).toEqual([
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Gustwork wrote a plan: " },
          { type: "text", text: "Fix *the* flake", marks: [{ type: "strong" }, { type: "link", attrs: { href: "https://h.acme.com/s/1" } }] },
          { type: "text", text: "." },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "Comment " }, { type: "text", text: "/gustwork implement", marks: [{ type: "code" }] }, { type: "text", text: " here." }] },
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "https://github.com/a/b/pull/1", marks: [{ type: "link", attrs: { href: "https://github.com/a/b/pull/1" } }] }] }] }],
      },
    ]);
    expect(markdownToAdf("See [the run](https://h.acme.com/runs/1).").content![0]!.content).toEqual([
      { type: "text", text: "See " },
      { type: "text", text: "the run", marks: [{ type: "link", attrs: { href: "https://h.acme.com/runs/1" } }] },
      { type: "text", text: "." },
    ]);
  });
});

describe("JiraTracker", () => {
  const ref = { tracker: "jira" as const, key: "PAY-4", id: "10001", project: "PAY", url: "https://acme.atlassian.net/browse/PAY-4" };
  const fake = (routes: Record<string, unknown>) => {
    const calls: { method: string; path: string; body: unknown; auth: string | null }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const path = url.replace("https://acme.atlassian.net/rest/api/3", "");
      calls.push({ method: init.method!, path, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get("authorization") });
      const key = `${init.method} ${path.split("?")[0]}`;
      return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    return { calls, fetch: f };
  };
  const tracker = (f: typeof fetch) => new JiraTracker({ url: "https://acme.atlassian.net", email: "gustwork@acme.com", apiToken: "tok", fetch: f });

  it("reads an issue by id, following it to its current key", async () => {
    const f = fake({ "GET /issue/10001": { id: "10001", key: "PAY-4", fields: { summary: "Flaky", description: "x", project: { key: "pay" } } } });
    expect(await tracker(f.fetch).getIssue("10001")).toEqual({ ref, title: "Flaky", body: "x" });
    expect(f.calls[0]!.auth).toBe(`Basic ${Buffer.from("gustwork@acme.com:tok").toString("base64")}`);
  });

  it("comments in ADF, links by URL and transitions by status name", async () => {
    const f = fake({
      "GET /issue/10001": { fields: { status: { name: "To Do" } } },
      "GET /issue/10001/transitions": { transitions: [{ id: "21", name: "Start", to: { name: "In Progress" } }] },
    });
    const t = tracker(f.fetch);
    await t.comment(ref, "hi");
    await t.link(ref, "https://github.com/a/b/pull/1", "Pull request #1");
    await t.setStatus(ref, "in progress");
    expect(f.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /issue/10001/comment",
      "POST /issue/10001/remotelink",
      "GET /issue/10001?fields=status",
      "GET /issue/10001/transitions",
      "POST /issue/10001/transitions",
    ]);
    expect(f.calls[4]!.body).toEqual({ transition: { id: "21" } });
    await expect(t.setStatus(ref, "Done")).rejects.toThrow(/no transition/);
  });

  it("leaves an issue already in the status alone", async () => {
    const f = fake({ "GET /issue/10001": { fields: { status: { name: "In Progress" } } } });
    await tracker(f.fetch).setStatus(ref, "In Progress");
    expect(f.calls).toHaveLength(1);
  });

  it("picks a transition by target status first, then by name", () => {
    const ts = [
      { id: "1", name: "Done", to: { name: "Closed" } },
      { id: "2", name: "Finish", to: { name: "Done" } },
    ];
    expect(pickTransition(ts, "done")?.id).toBe("2");
    expect(pickTransition(ts, "closed")?.id).toBe("1");
    expect(pickTransition(ts, "Review")).toBeUndefined();
  });
});
