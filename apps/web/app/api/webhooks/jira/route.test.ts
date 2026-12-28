/** Linear and Jira webhooks start work without a signed-in person: they must refuse anything the tracker didn't sign. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  started: [] as unknown[],
  result: { started: "plan", runId: "run-1", sessionId: "s-1" } as Record<string, string>,
  calls: [] as { url: string; method: string; body: unknown }[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@gustwork/db", async (orig) => ({ ...(await orig<typeof import("@gustwork/db")>()), ...(await import("@/test/fake-deliveries")) }));
vi.mock("@/lib/issues", () => ({
  startFromIssue: async (t: unknown) => {
    state.started.push(t);
    return state.result;
  },
}));

const jira = await import("./route");
const linear = await import("../linear/route");
const { forgetDeliveries } = await import("@/test/fake-deliveries");

const SECRET = "s3cret";
const hmac = (body: string) => createHmac("sha256", SECRET).update(body).digest("hex");

/** Answers the trackers' APIs the way they would for one issue. */
const fakeApis = (async (url: string, init: RequestInit = {}) => {
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  state.calls.push({ url, method: init.method ?? "GET", body });
  if (url.endsWith("/rest/api/3/myself")) return Response.json({ accountId: "gustwork-acc" });
  if (url.includes("/rest/api/3/issue/10001?")) return Response.json({ id: "10001", key: "PAY-4", fields: { summary: "Flaky checkout test", description: "fails on CI", project: { key: "PAY" } } });
  if (url.includes("/rest/api/3/issue/10001/comment")) return Response.json({});
  if (url === "https://api.linear.app/graphql") {
    if (body.query.includes("GustworkViewer")) return Response.json({ data: { viewer: { id: "gustwork-user" } } });
    if (body.query.includes("GustworkIssue")) {
      return Response.json({ data: { issue: { id: "issue-1", identifier: "ENG-12", title: "Add rate limits", description: "", url: "https://linear.app/acme/issue/ENG-12", team: { key: "ENG" } } } });
    }
    if (body.query.includes("GustworkComment")) return Response.json({ data: { commentCreate: { success: true } } });
  }
  return new Response("unexpected", { status: 500 });
}) as unknown as typeof fetch;

beforeEach(() => {
  forgetDeliveries();
  state.started = [];
  state.calls = [];
  state.result = { started: "plan", runId: "run-1", sessionId: "s-1" };
  vi.stubGlobal("fetch", fakeApis);
  vi.stubEnv("GUSTWORK_JIRA_URL", "https://acme.atlassian.net");
  vi.stubEnv("GUSTWORK_JIRA_EMAIL", "gustwork@acme.com");
  vi.stubEnv("GUSTWORK_JIRA_API_TOKEN", "tok");
  vi.stubEnv("GUSTWORK_JIRA_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("GUSTWORK_LINEAR_API_KEY", "lin_api_x");
  vi.stubEnv("GUSTWORK_LINEAR_WEBHOOK_SECRET", SECRET);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Jira webhook", () => {
  const labelled = () =>
    JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: Date.now(),
      user: { accountId: "acc-1", displayName: "Sam Lee", accountType: "atlassian" },
      issue: { id: "10001", key: "PAY-4", fields: { summary: "forged title" } },
      changelog: { items: [{ field: "labels", fromString: "", toString: "gustwork" }] },
    });
  const deliver = (body: string, signature: string | null = `sha256=${hmac(body)}`, headers: Record<string, string> = {}) =>
    jira.POST(new Request("http://gustwork.test/api/webhooks/jira", { method: "POST", body, headers: { ...headers, ...(signature ? { "x-hub-signature": signature } : {}) } }));

  describe("redeliveries (HALL-95)", () => {
    const sent = (body: string, id: string) => deliver(body, undefined, { "x-atlassian-webhook-identifier": id });

    it("does nothing for a delivery Jira sends again under the same identifier", async () => {
      const body = labelled();
      expect((await sent(body, "wh-1")).status).toBe(202);
      const again = await sent(body, "wh-1");
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
      // The same body under a new identifier is a new event.
      expect((await sent(body, "wh-2")).status).toBe(202);
      expect(state.started).toHaveLength(2);
    });

    it("tells deliveries apart by their body when there is no identifier", async () => {
      const body = labelled();
      expect((await deliver(body)).status).toBe(202);
      expect(await (await deliver(body)).json()).toEqual({ ok: true, skipped: "already handled" });
      expect((await deliver(body.replace("forged title", "another event"))).status).toBe(202);
      expect(state.started).toHaveLength(2);
    });

    it("acts on a delivery sent again after the reason it was skipped is fixed", async () => {
      const body = labelled();
      state.result = { ignored: "the Jira project PAY isn't mapped to a Gustwork workspace" };
      expect(await (await sent(body, "wh-3")).json()).toEqual({ ok: true, skipped: state.result.ignored });
      state.result = { started: "plan", runId: "run-1", sessionId: "s-1" };
      expect((await sent(body, "wh-3")).status).toBe(202);
    });
  });

  it("answers 503 until Jira is connected", async () => {
    vi.stubEnv("GUSTWORK_JIRA_WEBHOOK_SECRET", "");
    expect((await deliver(labelled())).status).toBe(503);
  });

  it("refuses unsigned and wrongly signed deliveries before doing anything", async () => {
    expect((await deliver(labelled(), null)).status).toBe(401);
    expect((await deliver(labelled(), `sha256=${"0".repeat(64)}`)).status).toBe(401);
    expect(state.started).toEqual([]);
    expect(state.calls).toEqual([]);
  });

  it("starts work with the issue as Jira reports it, not as the payload claims", async () => {
    const res = await deliver(labelled());
    expect(res.status).toBe(202);
    expect(state.started).toEqual([
      {
        command: "plan",
        issue: { tracker: "jira", key: "PAY-4", id: "10001", project: "PAY", url: "https://acme.atlassian.net/browse/PAY-4", title: "Flaky checkout test", body: "fails on CI" },
        sender: "Sam Lee",
        instructions: "",
      },
    ]);
  });

  it("comments the reason on the issue when nothing starts", async () => {
    state.result = { ignored: "the Jira project PAY isn't mapped to a Gustwork workspace" };
    const res = await deliver(labelled());
    expect(await res.json()).toEqual({ ok: true, skipped: state.result.ignored });
    const comment = state.calls.find((c) => c.method === "POST" && c.url.endsWith("/issue/10001/comment"));
    expect(JSON.stringify(comment?.body)).toContain("isn't mapped to a Gustwork workspace");
  });
});

describe("Linear webhook", () => {
  const commented = (actorId = "u1") =>
    JSON.stringify({
      action: "create",
      type: "Comment",
      webhookTimestamp: Date.now(),
      actor: { id: actorId, name: "Sam Lee", type: "user" },
      data: { id: "c1", body: "/gustwork plan with tests", issueId: "issue-1" },
    });
  const deliver = (body: string, signature: string | null = hmac(body), headers: Record<string, string> = {}) =>
    linear.POST(new Request("http://gustwork.test/api/webhooks/linear", { method: "POST", body, headers: { ...headers, ...(signature ? { "linear-signature": signature } : {}) } }));

  describe("redeliveries (HALL-95)", () => {
    const sent = (body: string, id: string) => deliver(body, undefined, { "linear-delivery": id });

    it("does nothing for a delivery Linear sends again under the same delivery id", async () => {
      const body = commented();
      expect((await sent(body, "234d1a4e-b617-4388-90fe-adc3633d6b72")).status).toBe(202);
      const again = await sent(body, "234d1a4e-b617-4388-90fe-adc3633d6b72");
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ ok: true, skipped: "already handled" });
      expect((await sent(body, "another-delivery")).status).toBe(202);
      expect(state.started).toHaveLength(2);
    });

    it("tells deliveries apart by their body when there is no delivery id", async () => {
      const body = commented();
      expect((await deliver(body)).status).toBe(202);
      expect(await (await deliver(body)).json()).toEqual({ ok: true, skipped: "already handled" });
      expect((await deliver(body.replace("with tests", "with docs"))).status).toBe(202);
      expect(state.started).toHaveLength(2);
    });

    it("handles Gustwork's own skipped comment again rather than remembering it", async () => {
      const body = commented("gustwork-user");
      expect((await (await sent(body, "d-9")).json()).skipped).toMatch(/^done by /);
      expect((await (await sent(body, "d-9")).json()).skipped).toMatch(/^done by /);
    });
  });

  it("answers 503 until Linear is connected", async () => {
    vi.stubEnv("GUSTWORK_LINEAR_API_KEY", "");
    expect((await deliver(commented())).status).toBe(503);
  });

  it("refuses unsigned and wrongly signed deliveries", async () => {
    expect((await deliver(commented(), null)).status).toBe(401);
    expect((await deliver(commented(), hmac("other body"))).status).toBe(401);
    expect(state.started).toEqual([]);
  });

  it("starts work from a /gustwork comment", async () => {
    expect((await deliver(commented())).status).toBe(202);
    expect(state.started).toEqual([
      {
        command: "plan",
        issue: { tracker: "linear", key: "ENG-12", id: "issue-1", project: "ENG", url: "https://linear.app/acme/issue/ENG-12", title: "Add rate limits", body: "" },
        sender: "Sam Lee",
        instructions: "with tests",
      },
    ]);
  });

  it("ignores Gustwork's own comments", async () => {
    expect(await (await deliver(commented("gustwork-user"))).json()).toEqual({ ok: true, skipped: expect.stringMatching(/^done by /) });
    expect(state.started).toEqual([]);
  });
});
