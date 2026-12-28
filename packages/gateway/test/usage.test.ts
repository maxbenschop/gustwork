import { describe, expect, it } from "vitest";
import { budgetTokens, costUsd, formatPrices, NO_TERMS, NO_USAGE, parsePrices, priceFor, surcharge, type Terms } from "../src/pricing";
import { UsageMeter } from "../src/usage";

describe("UsageMeter", () => {
  it("reads a Responses API stream split across chunks", () => {
    const m = new UsageMeter("text/event-stream; charset=utf-8");
    const ev = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 300, output_tokens: 40, input_tokens_details: { cached_tokens: 200 } } } })}\n\n`;
    m.push(ev.slice(0, 30));
    m.push(ev.slice(30));
    expect(m.result()).toEqual({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 200, cacheWriteTokens: 0 });
  });

  it("tells what GPT wrote to the cache from plain input", () => {
    // OpenAI's own example (guides/prompt-caching): 12,000 in, of which 4,000 read from the cache and 7,000 written to it.
    const m = new UsageMeter("application/json");
    m.push(JSON.stringify({ usage: { input_tokens: 12_000, output_tokens: 500, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 } } }));
    expect(m.result()).toEqual({ inputTokens: 1000, outputTokens: 500, cacheReadTokens: 4000, cacheWriteTokens: 7000 });
  });

  it("counts Gemini's thinking, which is only in the total", () => {
    // Google's own example: 27 in, 45 out and 504 of thinking make 576.
    const gemini = new UsageMeter("text/event-stream");
    gemini.push(`data: ${JSON.stringify({ usage: { completion_tokens: 45, completion_tokens_details: { reasoning_tokens: 504 }, prompt_tokens: 27, total_tokens: 576 } })}\n\n`);
    expect(gemini.result()).toMatchObject({ inputTokens: 27, outputTokens: 549 });
    // OpenAI counts it in completion_tokens already.
    const gpt = new UsageMeter("application/json");
    gpt.push(JSON.stringify({ usage: { completion_tokens: 549, completion_tokens_details: { reasoning_tokens: 504 }, prompt_tokens: 27, total_tokens: 576 } }));
    expect(gpt.result()).toMatchObject({ inputTokens: 27, outputTokens: 549 });
  });

  it("counts the summaries Claude makes of a long conversation, which its totals leave out", () => {
    // Anthropic's own example (build-with-claude/compaction-threshold).
    const m = new UsageMeter("application/json");
    m.push(JSON.stringify({ usage: { input_tokens: 23_000, output_tokens: 1000, iterations: [{ type: "compaction", input_tokens: 180_000, output_tokens: 3500 }, { type: "message", input_tokens: 23_000, output_tokens: 1000 }] } }));
    expect(m.result()).toEqual({ inputTokens: 203_000, outputTokens: 4500, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  const terms = (type: string, ...events: object[]) => {
    const m = new UsageMeter(type);
    m.push(type.includes("json") ? JSON.stringify(events[0]) : `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`);
    m.result();
    return m.terms();
  };

  it("reads how Claude served an answer, which its stream says in parts", () => {
    expect(
      terms(
        "text/event-stream",
        // The cache part is Anthropic's own example (build-with-claude/prompt-caching).
        { type: "message_start", message: { usage: { input_tokens: 2048, cache_read_input_tokens: 1800, cache_creation_input_tokens: 248, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 148, ephemeral_1h_input_tokens: 100 }, service_tier: "standard", inference_geo: "us", speed: "fast" } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 503, server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 } } },
      ),
    ).toEqual({ longWrites: 100, searches: 2, speed: "fast", geo: "us", tier: undefined });
    expect(terms("application/json", { usage: { input_tokens: 0, output_tokens: 0, iterations: [{ type: "compaction", input_tokens: 9, output_tokens: 9, cache_creation: { ephemeral_1h_input_tokens: 7 } }] } })).toMatchObject({ longWrites: 7 });
  });

  it("reads how OpenAI served an answer, which it says beside the usage", () => {
    const usage = { input_tokens: 12_000, output_tokens: 500, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_12h_tokens: 6000, ttl_30m_tokens: 1000 } } };
    // What was asked for, and at the end what it was.
    expect(terms("text/event-stream", { type: "response.created", response: { service_tier: "auto" } }, { type: "response.completed", response: { service_tier: "priority", usage, tool_usage: { web_search: { num_requests: 4 } } } })).toEqual({ longWrites: 6000, searches: 4, speed: undefined, geo: undefined, tier: "priority" });
    expect(terms("text/event-stream", { service_tier: "flex", choices: [] })).toMatchObject({ tier: "flex" });
    expect(terms("application/json", { service_tier: null, usage: { prompt_tokens: 1, completion_tokens: 1 } })).toMatchObject({ ...NO_TERMS, tier: undefined });
  });

  it("ignores bodies without usage", () => {
    const m = new UsageMeter("application/json");
    m.push('{"input_tokens": 12}');
    expect(m.result()).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});

describe("pricing", () => {
  it("prefers the provider's prices", () => {
    expect(priceFor("claude-opus-5-5")).toMatchObject({ input: 4, output: 20 });
    expect(priceFor("claude-opus-5-5", { "claude-opus-5-5": { input: 1, output: 2 } })).toEqual({ input: 1, output: 2 });
    expect(priceFor("llama")).toBeUndefined();
  });

  it("estimates cost and budget tokens", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000 };
    expect(costUsd(u, { input: 2, output: 10 })).toBeCloseTo(2 + 2.5 + 0.2);
    expect(budgetTokens(u)).toBe(2_000_000);
  });

  it("knows the list prices of the models people use", () => {
    expect(priceFor("claude-opus-5-6")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    expect(priceFor("claude-sonnet-5-6")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
    expect(priceFor("gpt-6.3-astra")).toMatchObject({ input: 8, output: 40, cacheRead: 0.4 });
    expect(priceFor("gpt-6.2-sol")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
    expect(priceFor("gemini-4-neon")).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 });
    // The names the APIs give the same models: with a date, or the publisher in front.
    expect(priceFor("claude-haiku-4-5-20251001")).toEqual(priceFor("claude-haiku-4-5"));
    expect(priceFor("gpt-5.5-2026-04-23")).toEqual(priceFor("gpt-5.5"));
    expect(priceFor("models/gemini-4-neon")).toEqual(priceFor("gemini-4-neon"));
    expect(priceFor("google/gemini-4-neon")).toEqual(priceFor("gemini-4-neon"));
    // Another maker's model with a name that only starts the same has no price.
    expect(priceFor("gpt-oss-120b")).toBeUndefined();
    expect(priceFor("gpt-6.2-sol-mini")).toBeUndefined();
  });

  it("counts cache reads at what the model charges for them", () => {
    const read = { ...NO_USAGE, cacheReadTokens: 1_000_000 };
    expect(costUsd(read, priceFor("claude-fable-5-1"))).toBeCloseTo(0.25);
    expect(costUsd(read, priceFor("claude-fable-5"))).toBeCloseTo(1);
    expect(costUsd(read, priceFor("claude-opus-5-6"))).toBeCloseTo(0.2);
  });

  it("charges a long prompt the long price, for the whole request", () => {
    const haiku = priceFor("claude-haiku-5-5");
    expect(costUsd({ ...NO_USAGE, inputTokens: 100_000, outputTokens: 1000 }, haiku)).toBeCloseTo(0.01 + 0.0005, 6);
    expect(costUsd({ ...NO_USAGE, inputTokens: 100_001, outputTokens: 1000 }, haiku)).toBeCloseTo(0.05 + 0.0025, 6);
    // What is read from and written to the cache is part of the prompt's length, and gets dearer too.
    const cached = { ...NO_USAGE, inputTokens: 1000, cacheReadTokens: 90_000, cacheWriteTokens: 10_000 };
    expect(costUsd(cached, haiku)).toBeCloseTo((1000 * 0.5 + 90_000 * 0.05 + 10_000 * 0.625) / 1e6, 8);
    const sol = priceFor("gpt-6.2-sol");
    expect(costUsd({ ...NO_USAGE, inputTokens: 272_000 }, sol)).toBeCloseTo(0.544);
    expect(costUsd({ ...NO_USAGE, inputTokens: 272_001, outputTokens: 10_000 }, sol)).toBeCloseTo(1.088 + 0.15, 4);
  });

  /** What a million tokens of each kind cost, served like this. */
  const perMillion = (model: string, how: Partial<Terms>, price = priceFor(model)) => {
    const cost = (u: object, t: Partial<Terms> = {}) => Number(costUsd({ ...NO_USAGE, ...u }, price && { ...price, long: undefined }, surcharge(model, { ...NO_TERMS, ...how, ...t }))!.toPrecision(6));
    return { input: cost({ inputTokens: 1e6 }), output: cost({ outputTokens: 1e6 }), read: cost({ cacheReadTokens: 1e6 }), write: cost({ cacheWriteTokens: 1e6 }), longWrite: cost({ cacheWriteTokens: 1e6 }, { longWrites: 1e6 }) };
  };

  it("charges for the way Anthropic served a call", () => {
    // The prices of Claude Opus 5.5 on Anthropic's page: the usual ones, in fast mode, and in the US only.
    expect(perMillion("claude-opus-5-5", { speed: "standard", geo: "global" })).toEqual({ input: 4, output: 20, read: 0.2, write: 5, longWrite: 8 });
    expect(perMillion("claude-opus-5-5", { speed: "fast" })).toEqual({ input: 8, output: 40, read: 0.4, write: 10, longWrite: 16 });
    expect(perMillion("claude-opus-5-5", { geo: "us" })).toEqual({ input: 4.4, output: 22, read: 0.22, write: 5.5, longWrite: 8.8 });
    expect(perMillion("claude-opus-5-5", { speed: "fast", geo: "us" })).toMatchObject({ input: 8.8, output: 44 });
    // A price that somebody set is for the usual way too.
    expect(perMillion("claude-opus-5-5", { speed: "fast" }, { input: 3, output: 15 })).toMatchObject({ input: 6, output: 30, longWrite: 12 });
  });

  it("charges for the way OpenAI served a call", () => {
    // The prices on OpenAI's page, for Standard, Fast, Ultrafast and Flex.
    expect(perMillion("gpt-6.2-sol", { tier: "default" })).toEqual({ input: 2, output: 10, read: 0.1, write: 2.5, longWrite: 5 });
    expect(perMillion("gpt-6.2-sol", { tier: "priority" })).toEqual({ input: 4, output: 20, read: 0.2, write: 5, longWrite: 10 });
    expect(perMillion("gpt-6-astra", { tier: "ultrafast" })).toEqual({ input: 60, output: 300, read: 6, write: 75, longWrite: 150 });
    expect(perMillion("gpt-5.5-2026-04-23", { tier: "priority" })).toMatchObject({ input: 12.5, output: 75, read: 1.25 });
    expect(perMillion("gpt-4.1-mini", { tier: "priority" })).toMatchObject({ input: 0.7, output: 2.8, read: 0.175 });
    expect(perMillion("gpt-4o", { tier: "priority" })).toMatchObject({ input: 4.25, output: 17, read: 2.125 });
    expect(perMillion("gpt-5.4", { tier: "flex" })).toMatchObject({ input: 1.25, output: 7.5 });
  });

  it("charges both makers' searches, and nothing by the words of another maker's server", () => {
    const searched = { ...NO_TERMS, searches: 1000 };
    expect(costUsd(NO_USAGE, priceFor("claude-haiku-5-5"), surcharge("us.anthropic.claude-haiku-5-5-20261001-v1:0", searched))).toBeCloseTo(10);
    expect(costUsd(NO_USAGE, priceFor("gpt-6-luna"), surcharge("gpt-6-luna", searched))).toBeCloseTo(10);
    const own = { input: 1, output: 2 };
    for (const model of ["gpt-oss-120b", "qwen3-coder", "gemini-4-neon"]) expect(costUsd({ ...NO_USAGE, inputTokens: 1e6 }, own, surcharge(model, { ...searched, tier: "flex", speed: "fast", longWrites: 5 }))).toBe(1);
    // Without a price there is still none.
    expect(costUsd(NO_USAGE, undefined, surcharge("gpt-9", searched))).toBeNull();
  });

  it("adds the 10 percent OpenAI charges on its addresses for one region", () => {
    const at = (host: string) => ({ kind: "api" as const, baseUrl: `https://${host}/v1` });
    expect(priceFor("gpt-6.2-sol", {}, at("api.openai.com"))).toEqual(priceFor("gpt-6.2-sol"));
    expect(priceFor("gpt-6.2-sol", {}, at("eu.api.openai.com"))).toMatchObject({ input: 2.2, output: 11, cacheRead: 0.11, long: { input: 4.4 } });
    expect(priceFor("gpt-5.4-mini", {}, at("us.api.openai.com"))).toMatchObject({ input: 0.825 });
    // From the models of March 5, 2026 on, and only there.
    expect(priceFor("gpt-5.2", {}, at("eu.api.openai.com"))).toEqual(priceFor("gpt-5.2"));
    expect(priceFor("gpt-6.2-sol", {}, at("eu.api.openai.com.example.net"))).toEqual(priceFor("gpt-6.2-sol"));
    expect(priceFor("gpt-6.2-sol", { "gpt-6.2-sol": { input: 1, output: 5 } }, at("eu.api.openai.com"))).toEqual({ input: 1, output: 5 });
  });

  it("adds the 10 percent Google and AWS charge outside their global endpoint", () => {
    const vertex = (region: string) => ({ kind: "vertex" as const, settings: { region } });
    expect(priceFor("claude-sonnet-5-5", {}, vertex("global"))).toEqual(priceFor("claude-sonnet-5-5"));
    expect(priceFor("claude-sonnet-5-5", {}, vertex("eu"))).toMatchObject({ input: 2.2, output: 11, cacheRead: 0.11 });
    expect(priceFor("claude-haiku-4-5@20251001", {}, vertex("europe-west1"))).toMatchObject({ input: 1.1, output: 5.5 });
    expect(priceFor("claude-haiku-5-5", {}, vertex("us"))).toMatchObject({ input: 0.11, long: { over: 100_000, input: 0.55 } });
    expect(priceFor("gemini-4-neon", {}, vertex("us"))).toMatchObject({ input: 3.3, output: 16.5, cacheRead: 0.165 });
    // Before 4.5, and Gemini 2.5, there is one price.
    expect(priceFor("claude-opus-4-1@20250805", {}, vertex("us-east5"))).toMatchObject({ input: 15, output: 75 });
    expect(priceFor("gemini-2.5-pro", {}, vertex("us-central1"))).toMatchObject({ input: 1.25, output: 10 });
    const bedrock = (region: string) => ({ kind: "bedrock" as const, settings: { region } });
    expect(priceFor("global.anthropic.claude-sonnet-5-5-20260301-v1:0", {}, bedrock("us-east-1"))).toMatchObject({ input: 2, output: 10 });
    expect(priceFor("us.anthropic.claude-sonnet-5-5-20260301-v1:0", {}, bedrock("us-east-1"))).toMatchObject({ input: 2.2, output: 11 });
    expect(priceFor("us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0", {}, bedrock("us-gov-west-1"))).toMatchObject({ input: 3, output: 15 });
    // A price someone typed in is the real one already.
    expect(priceFor("claude-sonnet-5-5", { "claude-sonnet-5-5": { input: 1, output: 5 } }, vertex("eu"))).toEqual({ input: 1, output: 5 });
  });

  it("parses price lines", () => {
    expect(parsePrices("qwen3-coder: 0.2/0.8\n\nllama: 0/0")).toEqual({ "qwen3-coder": { input: 0.2, output: 0.8 }, llama: { input: 0, output: 0 } });
    expect(() => parsePrices("qwen3-coder 0.2")).toThrow(/model: input\/output/);
  });

  it("takes cache prices after the input and output price, and gives them back", () => {
    const text = "my-gpt: 2/10/0.1/2.5\nread-only: 2/10/0.1\nwrite-only: 2/10//2.5\nplain: 2/10";
    const prices = parsePrices(text);
    expect(prices).toEqual({
      "my-gpt": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      "read-only": { input: 2, output: 10, cacheRead: 0.1 },
      "write-only": { input: 2, output: 10, cacheWrite: 2.5 },
      plain: { input: 2, output: 10 },
    });
    expect(formatPrices(prices)).toBe(text);
    expect(costUsd({ ...NO_USAGE, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, prices["my-gpt"])).toBeCloseTo(2.6);
    expect(() => parsePrices("my-gpt: 2/10/0.1/2.5/9")).toThrow(/model: input\/output/);
    expect(() => parsePrices("my-gpt: 2/10/1.2.3")).toThrow(/prices must be numbers/);
  });
});
