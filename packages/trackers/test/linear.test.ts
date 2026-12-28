import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { linearConfig, LinearTracker, parseLinearWebhook, verifyLinearSignature } from "../src/index";

const NOW = 1_800_000_000_000;
const person = { id: "u1", name: "Sam Lee", type: "user" };

const labelled = (labels: { id: string; name: string }[], before: string[] | undefined, extra: Record<string, unknown> = {}) => ({
  action: "update",
  type: "Issue",
  webhookTimestamp: NOW,
  actor: person,
  data: { id: "issue-1", identifier: "ENG-12", labels },
  updatedFrom: before === undefined ? { title: "old" } : { labelIds: before },
  ...extra,
});

const comment = (body: string, extra: Record<string, unknown> = {}) => ({
  action: "create",
  type: "Comment",
  webhookTimestamp: NOW,
  actor: person,
  data: { id: "c1", body, issueId: "issue-1" },
  ...extra,
});

describe("parseLinearWebhook", () => {
  it("starts a plan when the gustwork label is added", () => {
    expect(parseLinearWebhook(labelled([{ id: "l1", name: "bug" }, { id: "l2", name: "Gustwork" }], ["l1"]), { now: NOW })).toEqual({
      trigger: { issueId: "issue-1", command: "plan", instructions: "", sender: "Sam Lee", senderId: "u1" },
    });
  });

  it("starts the flaky fixer for gustwork:flaky, also on a new issue", () => {
    expect(parseLinearWebhook(labelled([{ id: "l3", name: "gustwork:flaky" }], []), { now: NOW })).toMatchObject({ trigger: { command: "fix-flaky" } });
    expect(parseLinearWebhook({ ...labelled([{ id: "l3", name: "gustwork:flaky" }], undefined), action: "create", updatedFrom: undefined }, { now: NOW })).toMatchObject({
      trigger: { command: "fix-flaky" },
    });
  });

  it("ignores updates that keep an existing gustwork label or don't touch labels", () => {
    expect(parseLinearWebhook(labelled([{ id: "l2", name: "gustwork" }], ["l2"]), { now: NOW })).toHaveProperty("ignored");
    expect(parseLinearWebhook(labelled([{ id: "l2", name: "gustwork" }], undefined), { now: NOW })).toEqual({ ignored: "labels did not change" });
  });

  it("starts work from /gustwork comments, with instructions", () => {
    expect(parseLinearWebhook(comment("/gustwork implement keep it small"), { now: NOW })).toEqual({
      trigger: { issueId: "issue-1", command: "implement", instructions: "keep it small", sender: "Sam Lee", senderId: "u1" },
    });
    expect(parseLinearWebhook(comment("looks good"), { now: NOW })).toEqual({ ignored: "no /gustwork command" });
    expect(parseLinearWebhook(comment("/gustwork plan", { action: "update" }), { now: NOW })).toHaveProperty("ignored");
  });

  it("only lets people start work: not apps, integrations or Gustwork itself", () => {
    expect(parseLinearWebhook(comment("/gustwork plan", { actor: { id: "app", type: "OauthClient" } }), { now: NOW })).toEqual({ ignored: "not done by a person" });
    expect(parseLinearWebhook(comment("/gustwork plan", { actor: undefined }), { now: NOW })).toEqual({ ignored: "not done by a person" });
    expect(parseLinearWebhook(comment("/gustwork plan"), { now: NOW, selfId: "u1" })).toEqual({ ignored: "done by Gustwork" });
    const bot = comment("/gustwork plan");
    expect(parseLinearWebhook({ ...bot, data: { ...bot.data, botActor: { name: "Zapier" } } }, { now: NOW })).toEqual({ ignored: "comment by an integration" });
  });

  it("refuses old or undated deliveries, so a captured one can't be replayed", () => {
    expect(parseLinearWebhook(comment("/gustwork plan"), { now: NOW + 6 * 60_000 })).toHaveProperty("ignored");
    expect(parseLinearWebhook(comment("/gustwork plan", { webhookTimestamp: undefined }), { now: NOW })).toHaveProperty("ignored");
  });
});

describe("verifyLinearSignature", () => {
  it("accepts only the HMAC of the exact body", () => {
    const body = '{"a":1}';
    const sig = createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifyLinearSignature("s3cret", body, sig)).toBe(true);
    expect(verifyLinearSignature("s3cret", '{"a":2}', sig)).toBe(false);
    expect(verifyLinearSignature("other", body, sig)).toBe(false);
    expect(verifyLinearSignature("s3cret", body, null)).toBe(false);
  });
});

describe("linearConfig", () => {
  it("needs both the key and the webhook secret", () => {
    expect(linearConfig({ GUSTWORK_LINEAR_API_KEY: "lin_api_x" })).toBeNull();
    expect(linearConfig({ GUSTWORK_LINEAR_API_KEY: "lin_api_x", GUSTWORK_LINEAR_WEBHOOK_SECRET: "s" })).toEqual({ apiKey: "lin_api_x", webhookSecret: "s" });
  });
});

describe("LinearTracker", () => {
  const fake = (responses: Record<string, unknown>) => {
    const calls: { query: string; variables: Record<string, unknown>; auth: string | null }[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body));
      calls.push({ query, variables, auth: new Headers(init.headers).get("authorization") });
      const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
      return new Response(JSON.stringify({ data: responses[name] }), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetch: f };
  };
  const ref = { tracker: "linear" as const, key: "ENG-12", id: "issue-1", project: "ENG", url: "https://linear.app/acme/issue/ENG-12" };

  it("reads an issue into a reference keyed by its id and team", async () => {
    const f = fake({ GustworkIssue: { issue: { id: "issue-1", identifier: "ENG-12", title: "Flaky", description: null, url: ref.url, team: { key: "eng" } } } });
    const t = new LinearTracker({ apiKey: "lin_api_x", fetch: f.fetch });
    expect(await t.getIssue("issue-1")).toEqual({ ref, title: "Flaky", body: "" });
    expect(f.calls[0]!.auth).toBe("lin_api_x");
  });

  it("comments, links and moves the issue by its id", async () => {
    const f = fake({
      GustworkComment: { commentCreate: { success: true } },
      GustworkLink: { attachmentLinkURL: { success: true } },
      GustworkStates: { issue: { id: "issue-1", state: { id: "s1" }, team: { states: { nodes: [{ id: "s1", name: "Todo" }, { id: "s2", name: "In Review" }] } } } },
      GustworkMove: { issueUpdate: { success: true } },
    });
    const t = new LinearTracker({ apiKey: "oauth-token", fetch: f.fetch });
    await t.comment(ref, "hi");
    await t.link(ref, "https://github.com/acme/api/pull/3", "Pull request #3");
    await t.setStatus(ref, "in review");
    expect(f.calls.map((c) => c.variables)).toEqual([
      { issueId: "issue-1", body: "hi" },
      { issueId: "issue-1", url: "https://github.com/acme/api/pull/3", title: "Pull request #3" },
      { id: "issue-1" },
      { id: "issue-1", stateId: "s2" },
    ]);
    expect(f.calls[0]!.auth).toBe("Bearer oauth-token");
    await expect(t.setStatus(ref, "Shipped")).rejects.toThrow(/no workflow state/);
    await expect(t.comment({ tracker: "github", repo: "a/b", number: 1, url: "" }, "x")).rejects.toThrow(/not a linear issue/);
  });
});
