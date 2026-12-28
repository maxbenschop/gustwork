import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LatestFailure } from "../src/explain";
import { ModelGateway, type Route } from "../src/gateway";

/* Why an agent gave up, from what the gateway saw of its last call. Every call goes through the real gateway, so a change in what it records shows here. */

/** What the provider answers next; null hangs up without an answer. */
let answer: { status: number; body: string } | null = null;
let server: Server;
let origin: string;
const gateway = new ModelGateway({
  sleep: async () => {},
  maxInFlight: 1,
  fetch: async () => {
    if (!answer) throw new TypeError("fetch failed");
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
  },
});

beforeAll(async () => {
  server = createServer(gateway.handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());
beforeEach(() => {
  answer = null;
});

function run(over: Partial<Route> = {}) {
  const route: Route = { providerId: "p1", providerName: "OpenAI", model: "gpt-9", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-real-key", ...over };
  const latest = new LatestFailure();
  const { baseUrl, apiKey } = gateway.grant({ runId: "r", routes: [route], record: (c) => latest.saw(c, route.providerName) }).access(origin);
  const call = async (reply: typeof answer, path = route.protocol === "openai" ? "/responses" : "/v1/messages", body: object = { model: route.model }) => {
    answer = reply;
    const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await res.text();
  };
  return { latest, call };
}
const error = (status: number, e: object) => ({ status, body: JSON.stringify({ error: e }) });
const QUOTA = { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" };
const RATE = { message: "Rate limit reached for gpt-9 on tokens per min (TPM): Limit 30000. You can increase your rate limit by adding a payment method at https://platform.openai.com/account/billing.", type: "tokens", code: "rate_limit_exceeded" };

describe("LatestFailure", () => {
  it.each([
    ["a wrong key", error(401, { message: "Incorrect API key provided" }), "OpenAI refused the key or credentials Gustwork uses for it (HTTP 401). Check them under Admin → Models, then start the run again."],
    ["no credit, which Codex only reports as a 429", error(429, QUOTA), "OpenAI says this account has no credit or quota left. Add credit or raise the limit there, then start the run again."],
    ["a rate limit, even one that mentions billing", error(429, RATE), "OpenAI is limiting how much this account may use gpt-9 (HTTP 429). Start the run again in a few minutes, or add a fallback model under Admin → Models → Routing."],
    ["no access to the model", error(403, { message: "Project does not have access to model" }), "OpenAI doesn't let the key Gustwork uses call gpt-9 (HTTP 403). Give the key access there, or pick another model."],
    [
      "a missing model or endpoint",
      error(404, { message: "The model does not exist" }),
      "OpenAI has no gpt-9 at the address Gustwork uses (HTTP 404). Check the model's name and the base URL or location under Admin → Models. Codex also needs a server with OpenAI's Responses API.",
    ],
    ["an outage", { status: 503, body: "" }, "OpenAI couldn't answer (HTTP 503). Start the run again later, or add a fallback model under Admin → Models → Routing."],
    ["a request the provider can't use", error(400, { message: "Unsupported parameter" }), "OpenAI refused the agent's request to gpt-9 (HTTP 400)."],
    ["an address that has moved", { status: 308, body: "" }, "OpenAI redirects to another address (HTTP 308), which Gustwork doesn't follow. Use that address as the base URL under Admin → Models."],
    ["a server that isn't there", null, "Gustwork could not reach OpenAI: fetch failed. Check its base URL under Admin → Models, and that the worker can reach it."],
  ])("explains %s", async (_, reply, expected) => {
    const { latest, call } = run();
    await call(reply);
    expect(latest.explain("codex's own words")).toBe(expected);
  });

  it("finds no credit in the agent's words when the gateway kept only the status", async () => {
    // Anthropic answers 400 when the credit is gone, and Claude Code says so in its own words.
    const { latest, call } = run({ providerName: "Anthropic", protocol: "anthropic", model: "claude-sonnet-5-6" });
    await call({ status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }) });
    expect(latest.explain("Credit balance is too low")).toMatch(/^Anthropic says this account has no credit/);
  });

  it("leaves the endpoint advice out for agents that don't need the Responses API", async () => {
    const { latest, call } = run({ providerName: "Anthropic", protocol: "anthropic" });
    await call(error(404, { message: "model: nope" }));
    expect(latest.explain("")).not.toContain("Responses API");
  });

  it("says so when Gustwork itself refused the call", async () => {
    const { latest, call } = run();
    await call({ status: 200, body: "{}" }, "/responses", { model: "gpt-other" });
    expect(latest.explain("")).toBe("Gustwork refused the agent's last model call: this run may only use gpt-9, not gpt-other.");
  });

  it("has nothing to say once a call worked, or about calls an agent can do without", async () => {
    const { latest, call } = run();
    expect(latest.explain("")).toBeUndefined();
    await call(error(500, {}));
    await call({ status: 200, body: "{}" });
    expect(latest.explain("Credit balance is too low")).toBeUndefined();
    await call({ status: 200, body: "{}" }, "/files");
    expect(latest.explain("")).toBeUndefined();
  });

  it("doesn't blame the provider when the agent was stopped in the middle of a call", async () => {
    let hang!: () => void;
    const held = new Promise<void>((r) => (hang = r));
    const slow = new ModelGateway({ sleep: async () => {}, fetch: (_url, init) => new Promise((_, reject) => (hang(), init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) });
    const s = createServer(slow.handler);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const latest = new LatestFailure();
    let recorded!: () => void;
    const done = new Promise<void>((r) => (recorded = r));
    const route: Route = { providerId: "p1", providerName: "OpenAI", model: "gpt-9", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "k" };
    const access = slow.grant({ runId: "r", routes: [route], record: (c) => (latest.saw(c, "OpenAI"), recorded()) }).access(`http://127.0.0.1:${(s.address() as AddressInfo).port}`);
    const stop = new AbortController();
    const res = fetch(`${access.baseUrl}/responses`, { method: "POST", headers: { authorization: `Bearer ${access.apiKey}` }, body: JSON.stringify({ model: "gpt-9" }), signal: stop.signal }).catch(() => {});
    await held;
    stop.abort();
    await Promise.all([res, done]);
    s.close();
    expect(latest.explain("")).toBeUndefined();
  });
});
