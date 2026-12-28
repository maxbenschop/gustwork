import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { IncompleteAnswer, type ModelAccess } from "@gustwork/core";
import { afterEach, describe, expect, it } from "vitest";
import { HttpChatModel, ModelCallError } from "../src/chat";
import { ModelGateway } from "../src/gateway";

/**
 * The calls reviewers and evals make. An answer that isn't whole has to be told apart from a whole
 * one: a cut-off review used to be posted as "No findings" (gustwork#400).
 */
const access = (protocol: ModelAccess["protocol"]): ModelAccess => ({ model: "m", protocol, baseUrl: "http://gateway/model", apiKey: "hly_1" });
const ask = { system: "s", user: "u" };

type Event = { type: string; [k: string]: unknown };
const stream = (...events: Event[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const sse = (text: string, bytesAtOnce = Infinity) => {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += bytesAtOnce) c.enqueue(bytes.slice(i, i + bytesAtOnce));
      c.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
};
const start: Event = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 1 } } };
const thinking = (index: number, text: string): Event[] => [
  { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "ping" },
  { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } },
  { type: "content_block_stop", index },
];
const text = (index: number, ...parts: string[]): Event[] => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  ...parts.map((part) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text: part } })),
  { type: "content_block_stop", index },
];
const end = (stop_reason: string): Event[] => [{ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
const chat = (message: object, finish_reason?: string | null) => Response.json({ choices: [{ index: 0, message: { role: "assistant", ...message }, ...(finish_reason === undefined ? {} : { finish_reason }) }] });
/** One part of a streamed chat completion, and the line that ends one. */
const chunk = (delta: object, finish_reason: string | null | undefined = null, more: object = {}) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...more })}\n\n`;
const DONE = "data: [DONE]\n\n";

/** A chat model whose provider gives these answers, one per call. The last one stays. */
function model(...answers: (() => Response)[]) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const waits: number[] = [];
  const http = new HttpChatModel(
    (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return answers[Math.min(sent.length, answers.length) - 1]!();
    }) as typeof fetch,
    async (ms) => void waits.push(ms),
  );
  return { http, sent, waits };
}

// A diff is cut to a length before a reviewer gets it. Providers answer half an emoji with 400: not valid JSON (gustwork#454).
it.each(["anthropic", "openai"] as const)("sends a prompt that was cut halfway an emoji as valid JSON (%s)", async (protocol) => {
  const { http, sent } = model(() => (protocol === "anthropic" ? sse(stream(start, ...text(0, "ok"), ...end("end_turn"))) : chat({ content: "ok" }, "stop")));
  await http.complete({ model: access(protocol), system: "s", user: "+ ship it 🚀".slice(0, -1) });
  expect(sent[0]!.body.messages).toContainEqual({ role: "user", content: "+ ship it �" });
});

describe("an answer from the Messages API", () => {
  it("has room to think, and is streamed because it may take long", async () => {
    const { http, sent } = model(() => sse(stream(start, ...thinking(0, "Hmm."), ...text(1, "No ", "findings é"), ...end("end_turn")), 7));
    expect(await http.complete({ model: access("anthropic"), ...ask })).toBe("No findings é");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "http://gateway/model/v1/messages", body: { model: "m", max_tokens: 32_000, stream: true } });
  });

  it("is read just as well from a server that doesn't stream", async () => {
    const whole = (stop_reason?: string) => () => Response.json({ content: [{ type: "thinking", thinking: "Hmm." }, { type: "text", text: "Fine." }], stop_reason });
    expect(await model(whole("end_turn")).http.complete({ model: access("anthropic"), ...ask })).toBe("Fine.");
    expect(await model(whole()).http.complete({ model: access("anthropic"), ...ask })).toBe("Fine.");
    await expect(model(whole("max_tokens")).http.complete({ model: access("anthropic"), ...ask })).rejects.toThrow("The model's answer was cut off at the limit of 32,000 tokens.");
  });

  it.each([
    ["max_tokens", "The model's answer was cut off at the limit of 32,000 tokens."],
    ["model_context_window_exceeded", "The model's answer was cut off because its context window was full."],
    ["refusal", "The model refused to answer."],
    ["pause_turn", "The model stopped before its answer was finished (pause_turn)."],
  ])("isn't whole when the model stopped with %s", async (reason, message) => {
    const { http, sent } = model(() => sse(stream(start, ...text(0, '{"summary":"Looks good","findings":[]}'), ...end(reason))));
    const err = await http.complete({ model: access("anthropic"), ...ask }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteAnswer);
    expect((err as Error).message).toBe(message);
    // Asking again would cost as much and end the same way.
    expect(sent).toHaveLength(1);
  });

  it("isn't an answer when thinking took all the room, or when there is nothing in it", async () => {
    await expect(model(() => sse(stream(start, ...thinking(0, "Hmm."), ...end("max_tokens")))).http.complete({ model: access("anthropic"), ...ask })).rejects.toThrow("cut off at the limit of 32,000 tokens");
    const err = await model(() => sse(stream(start, ...end("end_turn")))).http.complete({ model: access("anthropic"), ...ask }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteAnswer);
    expect((err as Error).message).toBe("The model's answer was empty.");
  });

  // https://platform.claude.com/docs/en/build-with-claude/streaming#error-events
  const overloaded = () => sse(stream(start, ...text(0, '{"summary":').slice(0, 2), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
  const brokenOff = () => sse(stream(start, ...text(0, '{"summary":').slice(0, 2)) + 'data: {"type":"content_blo');

  it("is asked for again when it breaks off, because the gateway can't any more", async () => {
    const { http, sent, waits } = model(overloaded, brokenOff, () => sse(stream(start, ...text(0, "Fine."), ...end("end_turn"))));
    expect(await http.complete({ model: access("anthropic"), ...ask })).toBe("Fine.");
    expect(sent).toHaveLength(3);
    expect(waits).toEqual([2000, 4000]);
  });

  it("isn't whole when it keeps breaking off", async () => {
    const { http, sent } = model(brokenOff, brokenOff, overloaded);
    const err = await http.complete({ model: access("anthropic"), ...ask }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteAnswer);
    expect((err as Error).message).toBe("The model's answer broke off before it was finished (overloaded_error).");
    expect(sent).toHaveLength(3);
  });
});

describe("an answer from Chat Completions", () => {
  it("is streamed, because a model of your own may need longer than Node waits for a silent server", async () => {
    const used = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 5 } })}\n\n`;
    const parts = [": waiting\n\n", chunk({ role: "assistant", content: "" }), chunk({ content: null, reasoning_content: "Hmm." }), chunk({ content: "No " }), chunk({ content: "findings é" }), chunk({}, "stop"), used, DONE];
    const { http, sent } = model(() => sse(parts.join(""), 7));
    expect(await http.complete({ model: access("openai"), ...ask })).toBe("No findings é");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "http://gateway/model/chat/completions", body: { model: "m", stream: true } });
  });

  it("is asked for in one piece when the server can't stream it", async () => {
    // What Azure OpenAI says when its API version is older than the field.
    const cant = () => Response.json({ error: { message: "Unrecognized request argument supplied: stream_options" } }, { status: 400 });
    const { http, sent, waits } = model(cant, () => chat({ content: "Fine." }, "stop"));
    expect(await http.complete({ model: access("openai"), ...ask })).toBe("Fine.");
    expect(sent.map((s) => s.body.stream)).toEqual([true, undefined]);
    expect(waits).toEqual([]);
    const wrong = model(() => Response.json({ error: { message: "the prompt is too long" } }, { status: 400 }));
    await expect(wrong.http.complete({ model: access("openai"), ...ask })).rejects.toThrow("model call failed: 400");
    expect(wrong.sent).toHaveLength(1);
  });

  const cut = chunk({ content: '{"summary":' });
  const brokenOff = () => sse(`${cut}data: {"choi`);
  // OpenRouter ends a completion that failed like this; vLLM says it apart, and then that it is done.
  const failed = () => sse(cut + chunk({ content: "" }, "error", { error: { code: "server_error", message: "Provider disconnected" } }));
  const failedApart = (error: unknown) => () => sse(`${cut}data: ${JSON.stringify({ error })}\n\n${DONE}`);

  it("is asked for again when it breaks off", async () => {
    const { http, sent, waits } = model(brokenOff, failed, () => sse(chunk({ content: "Fine." }, "stop") + DONE));
    expect(await http.complete({ model: access("openai"), ...ask })).toBe("Fine.");
    expect(sent).toHaveLength(3);
    expect(waits).toEqual([2000, 4000]);
  });

  it.each([
    ["the connection breaks", brokenOff, ""],
    ["the provider says that it failed", failed, " (server_error)"],
    ["the server says what kind of error it is", failedApart({ message: "out of memory", type: "InternalServerError", code: 500 }), " (InternalServerError)"],
    ["the server only says what happened", failedApart("Request failed during generation"), " (error)"],
  ])("isn't whole when it keeps breaking off: %s", async (_when, answer, why) => {
    const { http, sent } = model(answer);
    const err = await http.complete({ model: access("openai"), ...ask }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteAnswer);
    expect((err as Error).message).toBe(`The model's answer broke off before it was finished${why}.`);
    expect(sent).toHaveLength(3);
  });

  it("isn't an answer when the server sent none", async () => {
    await expect(model(() => Response.json({ object: "error", message: "out of memory" })).http.complete({ model: access("openai"), ...ask })).rejects.toThrow(IncompleteAnswer);
  });
});

describe.each([
  ["in one piece", chat],
  ["streamed", (message: object, reason?: string | null) => sse(chunk(message) + chunk({}, reason) + DONE)],
])("an answer from Chat Completions, %s", (_how, answer) => {
  it.each([["stop"], ["stop_sequence"], ["eos_token"], [null], [undefined]])("is whole when the server says %s", async (reason) => {
    expect(await model(() => answer({ content: "Fine." }, reason)).http.complete({ model: access("openai"), ...ask })).toBe("Fine.");
  });

  it.each([
    [{ content: '{"summary":"Looks good","findings":[]}' }, "length", "The model's answer was cut off at its output limit."],
    [{ content: "" }, "length", "The model's answer was cut off at its output limit."],
    [{ content: "Fi" }, "content_filter", "The provider's content filter stopped the answer."],
    [{ content: null, refusal: "I can't help with that." }, "stop", "The model refused to answer."],
    [{ content: "Fi" }, "abort", "The model stopped before its answer was finished (abort)."],
    [{ content: null }, "stop", "The model's answer was empty."],
    [{ content: " \n" }, "stop", "The model's answer was empty."],
    [{ content: [{ type: "thinking", thinking: "Hmm." }] }, "stop", "The model's answer was empty."],
  ])("isn't whole: %j with %s", async (message, reason, said) => {
    const { http, sent } = model(() => answer(message, reason));
    const err = await http.complete({ model: access("openai"), ...ask }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteAnswer);
    expect((err as Error).message).toBe(said);
    expect(sent).toHaveLength(1);
  });
});

describe("a rate limit", () => {
  const limited = (retryAfter?: string) => () => Response.json({ error: { message: "slow down" } }, { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });
  const fine = () => chat({ content: "Fine." }, "stop");

  it("is waited out for as long as the gateway says", async () => {
    const { http, waits } = model(limited("15"), limited("60"), fine);
    expect(await http.complete({ model: access("openai"), ...ask })).toBe("Fine.");
    expect(waits).toEqual([15_000, 60_000]);
  });

  it("isn't waited out for ever, or when waiting won't help", async () => {
    const forever = model(limited("60"));
    await expect(forever.http.complete({ model: access("openai"), ...ask })).rejects.toThrow(ModelCallError);
    expect(forever.waits).toEqual(Array.from({ length: 10 }, () => 60_000));
    const noCredit = model(limited());
    await expect(noCredit.http.complete({ model: access("openai"), ...ask })).rejects.toThrow("model call failed: 429");
    expect(noCredit.waits).toEqual([]);
  });
});

describe("through the gateway", () => {
  const servers: Server[] = [];
  afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))));
  const listen = async (server: Server) => {
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  // The gateway sets aside all a call may write. With room for one such call in the cap, the
  // others of an eval, which reviews three pull requests at once, wait for it instead of failing.
  it("reviews side by side under a small cap, each with its full room", async () => {
    const provider = await listen(
      createServer((req, res) => {
        req.resume();
        setTimeout(() => res.writeHead(200, { "content-type": "text/event-stream" }).end(stream(start, ...text(0, "Fine."), ...end("end_turn"))), 40);
      }),
    );
    const gateway = new ModelGateway();
    const calls: number[] = [];
    const grant = gateway.grant({
      runId: "eval",
      routes: [{ providerId: "p", providerName: "Anthropic", model: "claude-opus-5-6", protocol: "anthropic", baseUrl: provider, apiKey: "sk-real" }],
      budget: { usd: 1 },
      record: (c) => void calls.push(c.status),
    });
    const base = await listen(createServer(gateway.handler));
    const http = new HttpChatModel(fetch, (ms) => new Promise((r) => setTimeout(r, ms / 500)));
    const answers = await Promise.all([1, 2, 3].map(() => http.complete({ model: grant.access(base), ...ask })));
    expect(answers).toEqual(["Fine.", "Fine.", "Fine."]);
    expect(calls.filter((s) => s === 200)).toHaveLength(3);
    // Somebody had to wait: without that, this shows nothing.
    expect(calls).toContain(429);
  });
});
