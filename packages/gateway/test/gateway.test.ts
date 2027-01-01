import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpChatModel } from "../src/chat";
import { type CallRecord, ModelGateway, type Route } from "../src/gateway";

interface Seen {
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** A fake provider: each test queues the responses it should give. */
let upstream: Server;
let upstreamUrl: string;
let seen: Seen[] = [];
type Reply = (s: Seen) => { status: number; body: string; type?: string; headers?: Record<string, string>; delayMs?: number; until?: Promise<void> };
let replies: Reply[] = [];

let gwServer: Server;
let gwUrl: string;
let clock = 0;
const gateway = new ModelGateway({ sleep: async () => {}, now: () => clock, cooldownMs: 60_000 });

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s: Seen = { path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      seen.push(s);
      const r = (replies.shift() ?? ((() => ({ status: 500, body: "no reply queued" })) as Reply))(s);
      const answer = () => {
        if (!res.destroyed) res.writeHead(r.status, { "content-type": r.type ?? "application/json", ...r.headers }).end(r.body);
      };
      if (r.until) void r.until.then(answer);
      else setTimeout(answer, r.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  gwServer = createServer(gateway.handler);
  await new Promise<void>((r) => gwServer.listen(0, "127.0.0.1", r));
  gwUrl = `http://127.0.0.1:${(gwServer.address() as AddressInfo).port}`;
});
afterAll(() => {
  upstream.close();
  gwServer.close();
});
beforeEach(() => {
  seen = [];
  replies = [];
});

const route = (over: Partial<Route> = {}): Route => ({
  providerId: "p1",
  providerName: "Anthropic",
  model: "claude-sonnet-5-5",
  protocol: "anthropic",
  baseUrl: upstreamUrl,
  apiKey: "sk-real-key",
  ...over,
});

const message = (usage: object) => JSON.stringify({ type: "message", content: [{ type: "text", text: "hi" }], usage });

function grant(opts: Partial<Parameters<ModelGateway["grant"]>[0]> = {}) {
  const calls: CallRecord[] = [];
  const fallbacks: { from: string; to: string; reason: string }[] = [];
  const exceeded: string[] = [];
  const g = gateway.grant({
    runId: "run-1",
    userId: "user-1",
    routes: [route()],
    record: (c) => void calls.push(c),
    onFallback: (f) => void fallbacks.push(f),
    onBudgetExceeded: (r) => void exceeded.push(r),
    ...opts,
  });
  return { g, calls, fallbacks, exceeded, access: g.access(gwUrl) };
}

const post = (access: { baseUrl: string; apiKey: string }, body: object, path = "/v1/messages") =>
  fetch(`${access.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": access.apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });

describe("ModelGateway", () => {
  it("swaps the virtual key for the real one and records usage and cost", async () => {
    const { access, calls, g } = grant();
    expect(access.apiKey).toMatch(/^hly_/);
    expect(access.apiKey).not.toContain("sk-real-key");
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 }) }));
    const res = await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ type: "message" });
    expect(seen[0]!.path).toBe("/v1/messages");
    expect(seen[0]!.headers["x-api-key"]).toBe("sk-real-key");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ runId: "run-1", userId: "user-1", status: 200, model: "claude-sonnet-5-5", attempt: 1, fallback: false });
    expect(calls[0]!.usage).toEqual({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 5000, cacheWriteTokens: 0 });
    // $2 in, $10 out, $0.10 cache reads per million tokens.
    expect(calls[0]!.costUsd).toBeCloseTo((1000 * 2 + 200 * 10 + 5000 * 0.1) / 1e6, 10);
    expect(g.totals().calls).toBe(1);
  });

  it("keeps request and response bodies only when asked, cut to the limit (HALL-68)", async () => {
    const plain = grant();
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    await (await post(plain.access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] })).text();
    expect(plain.calls[0]!.bodies).toBeUndefined();

    const kept = grant({ captureBodies: 40 });
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    const res = await post(kept.access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] });
    expect(await res.json()).toMatchObject({ type: "message" });
    const bodies = kept.calls[0]!.bodies!;
    expect(bodies.request).toBe(JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [] }).slice(0, 40));
    expect(bodies.response).toBe(message({ input_tokens: 1, output_tokens: 1 }).slice(0, 40));
    expect(bodies.truncated).toBe(true);
    expect(JSON.stringify(bodies)).not.toContain("sk-real-key");
  });

  // On hosted, the database shows nothing to code that works for no organization (gustwork#455).
  it("asks and tells a grant's maker in the context the grant was made in", async () => {
    const run = new AsyncLocalStorage<string>();
    const asked: string[] = [];
    const as = (what: string) => void asked.push(`${what} as ${run.getStore() ?? "nobody"}`);
    const { access } = run.run("run 1", () =>
      grant({
        routes: [route(), route({ providerId: "p2", providerName: "Bedrock" })],
        budget: { tokens: 5 },
        record: () => as("record"),
        preflight: () => void as("preflight"),
        onFallback: () => as("onFallback"),
        onBudgetExceeded: () => as("onBudgetExceeded"),
        onLeftOut: () => as("onLeftOut"),
      }),
    );
    replies.push(...[1, 2, 3].map(() => () => ({ status: 529, body: "overloaded" })), () => ({ status: 200, body: message({ input_tokens: 10, output_tokens: 1 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [], tools: [{ type: "teleport_1" }] })).status).toBe(200);
    expect([...new Set(asked)].sort()).toEqual(["onBudgetExceeded", "onFallback", "onLeftOut", "preflight", "record"].map((what) => `${what} as run 1`));
  });

  it("tags each call with the run's current phase", async () => {
    const { access, calls, g } = grant();
    const ok = () => ({ status: 200, body: message({ input_tokens: 10, output_tokens: 1 }) });
    replies.push(ok, ok, ok);
    await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] });
    g.setPhase("implement");
    await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] });
    g.setPhase("review: security");
    await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] });
    await post(access, { model: "claude-opus-5-5", max_tokens: 10, messages: [] }); // refused, still tagged
    expect(calls.map((c) => c.phase)).toEqual([undefined, "implement", "review: security", "review: security"]);
  });

  it("meters streamed responses", async () => {
    const { access, calls } = grant();
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 1 } } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 42 } })}\n\n`,
    ].join("");
    replies.push(() => ({ status: 200, body: sse, type: "text/event-stream" }));
    const res = await post(access, { model: "claude-sonnet-5-5", stream: true, messages: [] });
    expect(await res.text()).toBe(sse);
    expect(calls[0]!.usage).toEqual({ inputTokens: 50, outputTokens: 42, cacheWriteTokens: 10, cacheReadTokens: 0 });
  });

  it("asks streamed chat completions for usage and meters them", async () => {
    const { access, calls } = grant({ routes: [route({ protocol: "openai", model: "qwen3-coder", providerName: "vLLM" })] });
    const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
    replies.push(() => ({
      status: 200,
      type: "text/event-stream",
      body: chunk({ choices: [{ delta: { content: "hi" } }] }) + chunk({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } } }) + "data: [DONE]\n\n",
    }));
    const res = await fetch(`${access.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${access.apiKey}` },
      body: JSON.stringify({ model: "qwen3-coder", stream: true, messages: [] }),
    });
    await res.text();
    expect(seen[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-real-key");
    expect(calls[0]!.usage).toEqual({ inputTokens: 20, outputTokens: 30, cacheReadTokens: 100, cacheWriteTokens: 0 });
    expect(calls[0]!.costUsd).toBeNull(); // no price known for a self-hosted model
  });

  it("refuses unknown keys, other models, and keys after revoke", async () => {
    const { access, g } = grant();
    expect((await post({ ...access, apiKey: "hly_nope" }, { model: "claude-sonnet-5-5" })).status).toBe(401);
    const other = await post(access, { model: "claude-opus-5-5" });
    expect(other.status).toBe(403);
    expect(JSON.stringify(await other.json())).toContain("may only use claude-sonnet-5-5");
    g.revoke();
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("stops a run that goes over its token budget", async () => {
    const { access, exceeded, g } = grant({ budget: { tokens: 1000 } });
    replies.push(() => ({ status: 200, body: message({ input_tokens: 900, output_tokens: 200 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(200);
    expect(g.exceeded()).toMatch(/used 1,100 tokens, its budget is 1,000/);
    expect(exceeded).toHaveLength(1);
    const refused = await post(access, { model: "claude-sonnet-5-5" });
    expect(refused.status).toBe(402);
    expect(JSON.stringify(await refused.json())).toContain("budget is 1,000");
    expect(seen).toHaveLength(1);
  });

  it("retries, then falls back to the next model and reports it", async () => {
    const backup = route({ providerId: "p2", providerName: "Backup", model: "claude-opus-5-5", apiKey: "sk-backup" });
    const { access, calls, fallbacks } = grant({ routes: [route(), backup] });
    replies.push(
      () => ({ status: 529, body: "overloaded" }),
      () => ({ status: 503, body: "down" }),
      () => ({ status: 500, body: "down" }),
      () => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }),
    );
    const res = await post(access, { model: "claude-sonnet-5-5" });
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.body.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(seen[3]!.headers["x-api-key"]).toBe("sk-backup");
    expect(fallbacks).toEqual([{ from: "claude-sonnet-5-5 (Anthropic)", to: "claude-opus-5-5 (Backup)", reason: "Anthropic answered 500: down" }]);
    expect(calls.map((c) => [c.status, c.attempt, c.fallback])).toEqual([
      [529, 1, false],
      [503, 2, false],
      [500, 3, false],
      [200, 1, true],
    ]);
  });

  it("skips a route its preflight refuses", async () => {
    const backup = route({ providerId: "p2", providerName: "Backup" });
    const { access, fallbacks } = grant({ routes: [route(), backup], preflight: (r) => (r.providerId === "p1" ? "monthly budget spent" : undefined) });
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(200);
    expect(fallbacks[0]!.reason).toBe("monthly budget spent");
  });

  it("passes request errors through without falling back", async () => {
    const { access, fallbacks } = grant({ routes: [route(), route({ providerId: "p2" })] });
    replies.push(() => ({ status: 400, body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad" } }) }));
    const res = await post(access, { model: "claude-sonnet-5-5" });
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(1);
    expect(fallbacks).toEqual([]);
  });

  it("answers in the client's format when every model fails", async () => {
    const { access } = grant({ routes: [route()] });
    replies.push(...Array(3).fill(() => ({ status: 503, body: "down" })));
    const res = await post(access, { model: "claude-sonnet-5-5" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ type: "error", error: { type: "api_error" } });
  });

  it("drops fallbacks that speak another protocol", async () => {
    const { access } = grant({ routes: [route(), route({ protocol: "openai", model: "gpt" })] });
    replies.push(...Array(3).fill(() => ({ status: 503, body: "down" })));
    await post(access, { model: "claude-sonnet-5-5" });
    expect(seen).toHaveLength(3);
  });

  it("refuses endpoints that act on the provider account, and logs each refusal", async () => {
    const { access, calls } = grant();
    const send = (method: string, path: string, body?: object) =>
      fetch(`${access.baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-api-key": access.apiKey },
        body: body ? JSON.stringify(body) : undefined,
      });
    // A batch names its models inside `requests`, so it would dodge the model lock and the budget.
    const batch = await send("POST", "/v1/messages/batches", { requests: [{ custom_id: "a", params: { model: "claude-opus-5-5", max_tokens: 10, messages: [] } }] });
    expect(batch.status).toBe(404);
    expect(await batch.json()).toMatchObject({ type: "error", error: { type: "not_found_error" } });
    expect((await send("GET", "/v1/files")).status).toBe(404);
    expect((await send("DELETE", "/v1/files/file_123")).status).toBe(404);
    expect((await send("GET", "/v1/messages")).status).toBe(404);
    expect(seen).toHaveLength(0);
    expect(calls.map((c) => [c.status, c.attempt, c.path])).toEqual([
      [404, 0, "/v1/messages/batches"],
      [404, 0, "/v1/files"],
      [404, 0, "/v1/files/file_123"],
      [404, 0, "/v1/messages"],
    ]);
  });

  it("refuses OpenAI account endpoints too", async () => {
    const { access } = grant({ routes: [route({ protocol: "openai", model: "gpt-5.5", providerName: "OpenAI" })] });
    const send = (method: string, path: string, body?: object) =>
      fetch(`${access.baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${access.apiKey}` },
        body: body ? JSON.stringify(body) : undefined,
      });
    for (const [method, path] of [["GET", "/files"], ["POST", "/batches"], ["POST", "/fine_tuning/jobs"], ["POST", "/embeddings"]] as const) {
      expect((await send(method, path, method === "POST" ? { model: "gpt-5.5" } : undefined)).status).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  it("requires model calls to name the run's model, and allows listing models", async () => {
    const { access, calls } = grant();
    expect((await post(access, { messages: [] })).status).toBe(400);
    replies.push(() => ({ status: 200, body: JSON.stringify({ input_tokens: 3 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5" }, "/v1/messages/count_tokens")).status).toBe(200);
    replies.push(() => ({ status: 200, body: JSON.stringify({ data: [] }) }));
    const models = await fetch(`${access.baseUrl}/v1/models`, { headers: { "x-api-key": access.apiKey } });
    expect(models.status).toBe(200);
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    // Claude Code adds ?beta=true; the query is kept.
    expect((await post(access, { model: "claude-sonnet-5-5" }, "/v1/messages?beta=true")).status).toBe(200);
    expect(seen.map((s) => s.path)).toEqual(["/v1/messages/count_tokens", "/v1/models", "/v1/messages?beta=true"]);
    expect(calls[0]).toMatchObject({ status: 400, attempt: 0 });
  });

  it("logs budget and wrong-model refusals", async () => {
    const { access, calls } = grant({ budget: { tokens: 1 } });
    expect((await post(access, { model: "claude-opus-5-5" })).status).toBe(403);
    replies.push(() => ({ status: 200, body: message({ input_tokens: 5, output_tokens: 5 }) }));
    await post(access, { model: "claude-sonnet-5-5" });
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(402);
    expect(calls.map((c) => [c.status, c.attempt, c.requestedModel])).toEqual([
      [403, 0, "claude-opus-5-5"],
      [200, 1, "claude-sonnet-5-5"],
      [402, 0, "claude-sonnet-5-5"],
    ]);
    expect(calls[2]!.error).toMatch(/budget/);
  });

  it("skips a failed route for the cooldown and reports each switch once", async () => {
    clock = 1_000_000;
    const backup = route({ providerId: "p2", providerName: "Backup", model: "claude-opus-5-5" });
    const { access, calls, fallbacks } = grant({ routes: [route(), backup] });
    const ok = () => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) });
    replies.push(...Array(3).fill(() => ({ status: 503, body: "down" })), ok);
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(200);
    // While the primary cools down, calls go straight to the backup: no retries, no new event.
    clock += 30_000;
    replies.push(ok, ok);
    await post(access, { model: "claude-sonnet-5-5" });
    await post(access, { model: "claude-sonnet-5-5" });
    expect(seen.map((s) => s.body.model)).toEqual([...Array(3).fill("claude-sonnet-5-5"), "claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"]);
    expect(fallbacks).toHaveLength(1);
    // After the cooldown the primary is tried again; it works, and the switch back is reported once.
    clock += 31_000;
    replies.push(ok, ok);
    await post(access, { model: "claude-sonnet-5-5" });
    await post(access, { model: "claude-sonnet-5-5" });
    expect(seen.slice(6).map((s) => s.body.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    expect(fallbacks).toEqual([
      { from: "claude-sonnet-5-5 (Anthropic)", to: "claude-opus-5-5 (Backup)", reason: "Anthropic answered 503: down" },
      { from: "claude-opus-5-5 (Backup)", to: "claude-sonnet-5-5 (Anthropic)", reason: "claude-sonnet-5-5 (Anthropic) is available again" },
    ]);
    expect(calls.filter((c) => c.status === 503)).toHaveLength(3);
  });

  it("still tries a cooling route when no later route is available", async () => {
    clock = 2_000_000;
    const { access } = grant({ routes: [route()] });
    replies.push(...Array(3).fill(() => ({ status: 503, body: "down" })));
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(503);
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(200);
  });

  it("records a stream whose client stops reading and then disconnects", async () => {
    const { access, calls, g } = grant();
    const start = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5000, output_tokens: 1 } } })}\n\n`;
    const delta = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "x".repeat(1000) } })}\n\n`;
    // Far more than the socket buffers hold, so the gateway has to wait for the client.
    replies.push(() => ({ status: 200, type: "text/event-stream", body: start + delta.repeat(25_000) }));
    const url = new URL(`${access.baseUrl}/v1/messages`);
    await new Promise<void>((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "x-api-key": access.apiKey } },
        (res) => {
          res.pause(); // never read
          setTimeout(() => {
            req.destroy();
            resolve();
          }, 300);
        },
      );
      req.on("error", () => {});
      req.on("close", () => resolve());
      req.end(JSON.stringify({ model: "claude-sonnet-5-5", stream: true, messages: [] }));
      setTimeout(() => reject(new Error("no response")), 5000);
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    expect(calls[0]).toMatchObject({ status: 200, attempt: 1 });
    expect(calls[0]!.error).toMatch(/disconnected|interrupted/);
    expect(calls[0]!.usage.inputTokens).toBe(5000);
    expect(g.totals().usage.inputTokens).toBe(5000);
  });

  it("keeps concurrent calls within the budget", async () => {
    const { access, g } = grant({ budget: { tokens: 1000 } });
    // About 375 prompt tokens plus at most 100 output, so two calls fit in the budget; each then reports 500.
    const big = { model: "claude-sonnet-5-5", max_tokens: 100, messages: [{ role: "user", content: "x".repeat(1400) }] };
    replies.push(...Array(50).fill(() => ({ status: 200, delayMs: 200, body: message({ input_tokens: 400, output_tokens: 100 }) })));
    const answers = await Promise.all(Array.from({ length: 50 }, () => post(access, big)));
    const statuses = answers.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    // The rest are refused: 429 while the two are in flight, 402 for a call that only arrives after they
    // settled (a slow machine takes longer than the upstream's 200 ms to send all fifty).
    expect(statuses.filter((s) => s === 429 || s === 402)).toHaveLength(48);
    // Only the first kind passes, so only that says when to try again (gustwork#405).
    expect(answers.map((r) => r.headers.get("retry-after"))).toEqual(statuses.map((s) => (s === 429 ? "15" : null)));
    expect(g.totals().usage.inputTokens + g.totals().usage.outputTokens).toBe(1000);
    // Once they settle the budget is spent, and the next call is refused outright.
    expect((await post(access, big)).status).toBe(402);
  });

  it("caps the calls a run has in flight", async () => {
    const { access, calls } = grant();
    // The upstream answers only once the calls over the cap are refused. After a fixed delay, a slow machine
    // could free a slot before the last call arrives.
    let release = () => {};
    const until = new Promise<void>((resolve) => (release = resolve));
    replies.push(...Array(12).fill(() => ({ status: 200, until, body: message({ input_tokens: 1, output_tokens: 1 }) })));
    const sent = Promise.all(Array.from({ length: 12 }, () => post(access, { model: "claude-sonnet-5-5" })));
    try {
      await vi.waitFor(() => expect(calls.filter((c) => c.status === 429)).toHaveLength(4), { timeout: 3000 });
    } finally {
      release();
    }
    const answers = await sent;
    const statuses = answers.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(8);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    // It passes, and Codex only tries again when it is told when (gustwork#405).
    expect(answers.map((r) => r.headers.get("retry-after"))).toEqual(statuses.map((s) => (s === 429 ? "15" : null)));
    expect(calls.filter((c) => c.status === 429 && c.attempt === 0)).toHaveLength(4);
    // Slots free up when calls finish.
    replies.length = 0;
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, { model: "claude-sonnet-5-5" })).status).toBe(200);
  });

  it("records a call whose client disconnects before the response", async () => {
    const { access, calls } = grant();
    replies.push(() => ({ status: 200, delayMs: 500, body: message({ input_tokens: 10, output_tokens: 10 }) }));
    const url = new URL(`${access.baseUrl}/v1/messages`);
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "x-api-key": access.apiKey } });
    req.on("error", () => {});
    req.end(JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }));
    setTimeout(() => req.destroy(), 100);
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    expect(calls[0]).toMatchObject({ status: 0, attempt: 1, error: "client disconnected before the response" });
    expect(seen).toHaveLength(1); // it did reach the provider
  });

  it("stops the run when every route has used its monthly budget", async () => {
    const { access, exceeded, g } = grant({ routes: [route(), route({ providerId: "p2" })], preflight: (r) => `${r.providerId} has used its monthly budget of $10` });
    const res = await post(access, { model: "claude-sonnet-5-5" });
    expect(res.status).toBe(402);
    expect(JSON.stringify(await res.json())).toContain("p2 has used its monthly budget of $10");
    expect(g.exceeded()).toBe("p2 has used its monthly budget of $10");
    expect(exceeded).toEqual(["p2 has used its monthly budget of $10"]);
    expect(seen).toHaveLength(0);
  });

  it("refuses a model without a price under a dollar budget, which could never stop it (gustwork#398)", async () => {
    const ask = { model: "qwen3-coder", max_tokens: 10, messages: [] };
    const ok = () => ({ status: 200, body: message({ input_tokens: 5_000_000, output_tokens: 5_000_000 }) });
    const unpriced = grant({ routes: [route({ model: "qwen3-coder" })], budget: { usd: 5 } });
    const res = await post(unpriced.access, ask);
    const reason = "qwen3-coder has no price, so this run's cap of $5.00 can't count it or stop it. Pick another model, or ask an admin to set its price under Admin → Models → Routing.";
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: { type: "budget_exceeded", message: `Gustwork: ${reason}` } });
    expect(seen).toHaveLength(0);
    expect(unpriced.exceeded).toEqual([reason]);

    // A price of its own settles it, also when that is 0; a budget in tokens never needed one.
    for (const over of [{ routes: [route({ model: "qwen3-coder", prices: { "qwen3-coder": { input: 0, output: 0 } } })], budget: { usd: 5 } }, { routes: [route({ model: "qwen3-coder" })], budget: { tokens: 100_000_000 } }]) {
      const { access, exceeded } = grant(over);
      replies.push(ok);
      expect((await post(access, ask)).status).toBe(200);
      expect(exceeded).toEqual([]);
    }
  });

  it("falls back from a model without a price to one a dollar budget can count (gustwork#398)", async () => {
    const { access, fallbacks, calls } = grant({ routes: [route({ model: "qwen3-coder" }), route({ providerId: "p2", providerName: "Backup" })], budget: { usd: 5 } });
    replies.push(() => ({ status: 200, body: message({ input_tokens: 10, output_tokens: 1 }) }));
    expect((await post(access, { model: "qwen3-coder", max_tokens: 10, messages: [] })).status).toBe(200);
    expect(calls.map((c) => c.model)).toEqual(["claude-sonnet-5-5"]);
    expect(fallbacks[0]!.reason).toMatch(/^qwen3-coder has no price/);
  });

  it("serves HttpChatModel, so reviewer calls are metered too", async () => {
    const { access, calls } = grant();
    replies.push(() => ({ status: 200, body: message({ input_tokens: 10, output_tokens: 5 }) }));
    expect(await new HttpChatModel().complete({ model: access, system: "s", user: "u" })).toBe("hi");
    expect(calls).toHaveLength(1);
  });

  it("streams a review from an OpenAI-compatible server and meters it", async () => {
    const { access, calls } = grant({ routes: [route({ protocol: "openai", model: "gpt-6.2-sol" })] });
    const chunks = [{ choices: [{ index: 0, delta: { content: "Fine." }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }];
    replies.push(() => ({ status: 200, type: "text/event-stream", body: `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n` }));
    expect(await new HttpChatModel().complete({ model: access, system: "s", user: "u" })).toBe("Fine.");
    expect(seen[0]).toMatchObject({ path: "/chat/completions", body: { stream: true, stream_options: { include_usage: true } } });
    expect(calls).toMatchObject([{ status: 200, usage: { inputTokens: 1000, outputTokens: 100 }, costUsd: 0.003 }]);
  });

  it("counts what a call cost for the way it was served, and for its searches", async () => {
    const { access, calls, g } = grant();
    const body = { type: "message", content: [], usage: { input_tokens: 1000, output_tokens: 200, inference_geo: "us", server_tool_use: { web_search_requests: 3 } } };
    replies.push(() => ({ status: 200, body: JSON.stringify(body) }));
    await (await post(access, { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] })).text();
    // $2 in and $10 out per million tokens, 10 percent more to stay in the US, and $10 per 1,000 searches.
    expect(calls[0]!.costUsd).toBeCloseTo(((1000 * 2 + 200 * 10) / 1e6) * 1.1 + 0.03, 10);
    expect(g.totals().costUsd).toBe(calls[0]!.costUsd);
  });
});

describe("rate limits (gustwork#405)", () => {
  const ask = { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] };
  const limited = (headers: Record<string, string> = {}) => () => ({ status: 429, headers, body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } }) });
  const noCredit = (headers: Record<string, string> = {}) => () => ({
    status: 429,
    headers,
    body: JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } }),
  });
  const three = (reply: Reply) => replies.push(reply, reply, reply);
  const backup = (over: Partial<Route> = {}) => route({ providerId: "p2", providerName: "Backup", ...over });
  const waits = async (access: { baseUrl: string; apiKey: string }, body: object = ask, path?: string) => {
    const res = await post(access, body, path);
    return { status: res.status, retryAfter: res.headers.get("retry-after"), shouldRetry: res.headers.get("x-should-retry"), error: ((await res.json()) as { error: { type: string; code?: string } }).error };
  };

  it("tells the agent when to try again: whole seconds, never over a minute, and always", async () => {
    clock = 5_000_000;
    const cases: [Record<string, string>, string][] = [
      [{ "retry-after": "56" }, "56"],
      [{ "retry-after": "432" }, "60"],
      [{ "retry-after": "0" }, "1"],
      // OpenAI and Azure also say it in milliseconds, which is the more exact of the two.
      [{ "retry-after-ms": "2400", "retry-after": "9" }, "3"],
      [{ "retry-after": new Date(clock + 30_000).toUTCString() }, "30"],
      [{ "retry-after": "soon" }, "15"],
      [{}, "15"],
    ];
    for (const [headers, seconds] of cases) {
      three(limited(headers));
      expect(await waits(grant().access)).toMatchObject({ status: 429, retryAfter: seconds, shouldRetry: null, error: { type: "rate_limit_error" } });
    }
  });

  it("first waits itself, as long as the provider asks and at most 20 seconds a try", async () => {
    const slept: number[] = [];
    const slow = new ModelGateway({ sleep: async (ms) => void slept.push(ms), now: () => clock });
    const server = createServer(slow.handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const access = slow.grant({ runId: "run-1", routes: [route()], record: () => {} }).access(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    replies.push(limited({ "retry-after": "56" }), limited({ "retry-after-ms": "1500" }), () => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, ask)).status).toBe(200);
    server.close();
    expect(slept).toEqual([20_000, 1500]);
  });

  it("promises nothing when waiting won't help, because the account has no credit", async () => {
    three(noCredit({ "retry-after": "20" }));
    const gpt = grant({ routes: [route({ protocol: "openai", model: "gpt-6.3-astra" })] });
    // Codex knows this code, and says what it means instead of trying again.
    expect(await waits(gpt.access, { model: "gpt-6.3-astra", input: "hi" }, "/responses")).toMatchObject({ status: 429, retryAfter: null, shouldRetry: "false", error: { type: "insufficient_quota", code: "insufficient_quota" } });
    three(noCredit());
    expect(await waits(grant().access)).toMatchObject({ status: 429, retryAfter: null, shouldRetry: "false", error: { type: "billing_error" } });
  });

  it("waits for the rate-limited model when its fallback can't help either", async () => {
    // The fallback's account is empty: only the first model comes back.
    three(limited({ "retry-after": "30" }));
    three(noCredit());
    expect(await waits(grant({ routes: [route(), backup()] }).access)).toMatchObject({ status: 429, retryAfter: "30", shouldRetry: null });
    // The same when the fallback has spent its monthly budget.
    three(limited({ "retry-after": "30" }));
    expect(await waits(grant({ routes: [route(), backup()], preflight: (r) => (r.providerId === "p2" ? "Backup has used its monthly budget of $10" : undefined) }).access)).toMatchObject({ status: 429, retryAfter: "30" });
    // Or when it is down: the shortest wait of the two that pass.
    three(limited({ "retry-after": "30" }));
    three(limited({ "retry-after": "12" }));
    expect(await waits(grant({ routes: [route(), backup()] }).access)).toMatchObject({ status: 429, retryAfter: "12" });
  });

  it("lets the agent come back for a model that is resting when the fallback runs out of credit", async () => {
    clock = 6_000_000;
    const { access } = grant({ routes: [route(), backup()] });
    three(limited());
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, ask)).status).toBe(200);
    three(noCredit());
    expect(await waits(access)).toMatchObject({ status: 429, retryAfter: "15", shouldRetry: null });
    // The next call tries both, and works.
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, ask)).status).toBe(200);
  });
});

describe("the provider's key stays in the worker (gustwork#408)", () => {
  const KEY = "sk-the-real-key-of-this-provider";
  const ask = { model: "claude-sonnet-5-5", max_tokens: 10, messages: [] };
  /** Everything a sandbox can read of an answer. */
  const read = async (res: Response) => JSON.stringify([...res.headers]) + (await res.text());
  const echoes =
    (status: number): Reply =>
    (s) => ({ status, headers: { "x-debug": String(s.headers["x-api-key"]) }, body: JSON.stringify({ error: { message: `no access with ${s.headers["x-api-key"]}` } }) });

  it("is cut out of a provider's error, whatever its status, and out of what is kept of the call", async () => {
    for (const status of [400, 401, 403, 404, 413, 429, 500, 529]) {
      const { access, calls, fallbacks } = grant({ routes: [route({ apiKey: KEY }), route({ providerId: "p2", providerName: "Backup", apiKey: KEY })], captureBodies: 10_000 });
      replies = Array(6).fill(echoes(status));
      const got = await read(await post(access, ask));
      expect(got, `${status}`).toContain("no access with [REDACTED]");
      expect(got, `${status}`).not.toContain(KEY);
      expect(JSON.stringify([calls, fallbacks]), `${status}`).not.toContain(KEY);
    }
  });

  it("is cut out of a stream too, also when it comes in two parts", async () => {
    const parts = [`event: error\ndata: {"type":"error","error":{"message":"bad key ${KEY.slice(0, 9)}`, `${KEY.slice(9)} and ${KEY}, sk-the-real"}}\n\n`];
    const streams = new ModelGateway({ fetch: async () => new Response(new ReadableStream({ pull: (c) => (parts.length ? c.enqueue(new TextEncoder().encode(parts.shift())) : c.close()) }), { headers: { "content-type": "text/event-stream" } }) });
    const server = createServer(streams.handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { baseUrl, apiKey } = streams.grant({ runId: "run-1", routes: [route({ apiKey: KEY })], record: () => {} }).access(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const text = await (await post({ baseUrl, apiKey }, { ...ask, stream: true })).text();
    server.close();
    // What only starts like the key is the provider's own text.
    expect(text).toBe('event: error\ndata: {"type":"error","error":{"message":"bad key [REDACTED] and [REDACTED], sk-the-real"}}\n\n');
  });

  it("leaves a model's answer alone when the key is a word it may use itself", async () => {
    const { access } = grant({ routes: [route({ apiKey: "not-needed" })] });
    replies.push(() => ({ status: 200, body: JSON.stringify({ type: "message", content: [{ type: "text", text: "A lock is not-needed here." }] }) }));
    expect(await (await post(access, ask)).json()).toMatchObject({ content: [{ text: "A lock is not-needed here." }] });
  });

  it("doesn't follow a provider's redirect, which would take the key to another address", async () => {
    const elsewhere: IncomingHttpHeaders[] = [];
    const other = createServer((req, res) => (elsewhere.push(req.headers), res.end(message({ input_tokens: 1, output_tokens: 1 }))));
    await new Promise<void>((r) => other.listen(0, "localhost", r));
    const location = `http://localhost:${(other.address() as AddressInfo).port}/v1/messages`;
    const { access, calls, fallbacks } = grant({ routes: [route({ apiKey: KEY }), route({ providerId: "p2", providerName: "Backup" })] });
    replies.push(() => ({ status: 307, headers: { location }, body: "" }), () => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(access, ask)).status).toBe(200);
    expect(elsewhere.map((h) => h["x-api-key"])).toEqual([]);
    // Trying again gives the same answer, so the fallback takes over at once.
    const why = "Anthropic redirected to another address (HTTP 307), which Gustwork doesn't follow";
    expect(calls.map((c) => [c.providerId, c.status, c.error])).toEqual([["p1", 307, why], ["p2", 200, undefined]]);
    expect(fallbacks).toMatchObject([{ reason: why }]);
    // Without a fallback the agent gets an error of its own, not the redirect.
    const alone = grant({ routes: [route({ apiKey: KEY })] });
    replies.push(() => ({ status: 308, headers: { location }, body: "" }));
    const res = await post(alone.access, ask);
    other.close();
    expect(res.status).toBe(502);
    expect(await read(res)).not.toContain("localhost");
    expect(elsewhere).toEqual([]);
  });

  it("is never sent with a character that no request can carry, which Node's error would repeat", async () => {
    const unusable = { "two lines": `${KEY}\n# rotate in March`, "a secret with several fields": `{\n  "ANTHROPIC_API_KEY": "${KEY}"\n}`, "an invisible space": `${KEY.slice(0, 12)}\u200b${KEY.slice(12)}` };
    for (const [name, apiKey] of Object.entries(unusable)) {
      const { access, calls } = grant({ routes: [route({ apiKey })] });
      const res = await post(access, ask);
      const got = await read(res);
      expect(res.status, name).toBe(502);
      expect(got, name).toContain("Gustwork: every configured model failed; last error: no credentials for Anthropic\"");
      expect(calls[0]!.error, name).toBe("no credentials for Anthropic: its API key has a line break or another character in it that a request can't carry");
      expect(got + JSON.stringify(calls), name).not.toContain("real-key");
    }
    expect(seen).toEqual([]);
    // Space around a key is dropped on the way, as it always was.
    replies.push(() => ({ status: 200, body: message({ input_tokens: 1, output_tokens: 1 }) }));
    expect((await post(grant({ routes: [route({ apiKey: `${KEY}\n` })] }).access, ask)).status).toBe(200);
    expect(seen[0]!.headers["x-api-key"]).toBe(KEY);
  });

  it("tells the sandbox that a call failed inside Gustwork, and only the log why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { access } = grant({ preflight: async () => Promise.reject(new Error("Failed query: select * from budgets where id = $1, connect ECONNREFUSED 10.0.0.5:5432")) });
    const res = await post(access, ask);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ type: "error", error: { type: "api_error", message: "Gustwork: the model gateway couldn't handle this call" } });
    expect(String(log.mock.calls[0])).toContain("Failed query");
    log.mockRestore();
    // The same for a provider that can't be reached: its address is the log's to know.
    const { access: lost, calls } = grant({ routes: [route({ baseUrl: "http://127.0.0.1:1" })] });
    expect(await (await post(lost, ask)).json()).toMatchObject({ error: { message: "Gustwork: every configured model failed; last error: could not reach Anthropic" } });
    expect(calls[0]!.error).toMatch(/^could not reach Anthropic: ./);
  });
});
