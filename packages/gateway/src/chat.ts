import { cleanJson, IncompleteAnswer, type ChatModel, type ModelAccess } from "@gustwork/core";
import { prepareUpstream, type UpstreamRoute } from "./cloud";
import type { CloudCredentials } from "./credentials";

/**
 * The most a model may write in the Messages API, which wants a limit. Its thinking counts too, and
 * Claude 5 and later think by default: with 4,096, a review of a hard change could end before its
 * answer began (gustwork#400).
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration#output-limit
 */
const MAX_TOKENS = 32_000;
/** How long one call may spend on waiting out rate limits. */
const PATIENCE_MS = 10 * 60_000;
/** How often an answer that breaks off is asked for. */
const TRIES = 3;

/**
 * Plain chat completions for non-agentic calls (reviewers, titles, summaries).
 * The worker points it at the model gateway, so these calls are metered and
 * budgeted like the agent's. Speaks the Anthropic Messages API and the OpenAI-compatible Chat Completions
 * API, which covers hosted providers and self-hosted servers (vLLM, Ollama,
 * LM Studio, LiteLLM, TGI).
 *
 * Every answer is streamed. Node gives up on a call that stays silent for five minutes, and a long
 * answer can take more, just as any answer of a model on a computer of your own.
 * https://platform.claude.com/docs/en/api/errors#long-requests
 */
export class HttpChatModel implements ChatModel {
  constructor(
    private fetchImpl: typeof fetch = fetch,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async complete({ model, system, user }: { model: ModelAccess; system: string; user: string }): Promise<string> {
    return model.protocol === "anthropic" ? this.anthropic(model, system, user) : this.openai(model, system, user);
  }

  private anthropic(m: ModelAccess, system: string, user: string) {
    const headers = { "x-api-key": m.apiKey, "anthropic-version": "2023-06-01" };
    const call = { model: m.model, max_tokens: MAX_TOKENS, stream: true, system, messages: [{ role: "user", content: user }] };
    return this.wholeAnswer(async () => read(await this.send(`${trim(m.baseUrl)}/v1/messages`, headers, call), MESSAGES), MAX_TOKENS);
  }

  private openai(m: ModelAccess, system: string, user: string) {
    const call = {
      model: m.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
    const send = (how: object) => this.send(`${trim(m.baseUrl)}/chat/completions`, m.apiKey ? { authorization: `Bearer ${m.apiKey}` } : {}, { ...call, ...how });
    return this.wholeAnswer(async () => {
      const res = await send({ stream: true }).catch((err: unknown) => {
        // Not every server streams every model, and Azure OpenAI before 2024-09-01-preview doesn't know the `stream_options` the gateway adds.
        if (err instanceof ModelCallError && err.status === 400 && /stream/i.test(err.message)) return send({});
        throw err;
      });
      return read(res, COMPLETIONS);
    });
  }

  /** Asks again for an answer that breaks off: the gateway can't, once it has passed on the first part. */
  private async wholeAnswer(ask: () => Promise<Answer>, limit?: number): Promise<string> {
    let why: string | undefined;
    for (let n = 1; n <= TRIES; n++) {
      if (n > 1) await this.sleep(1000 * 2 ** (n - 1));
      const { text, stop, error } = await ask();
      if (stop) return whole(text, stop, limit);
      why = error;
    }
    throw new IncompleteAnswer(`The model's answer broke off before it was finished${why ? ` (${why})` : ""}.`);
  }

  /**
   * Sends one call, and waits out a 429 that says when to come back, as the agents do. The gateway
   * answers one itself while the calls next to this one may still use the rest of a budget.
   */
  private async send(url: string, headers: Record<string, string>, body: object): Promise<Response> {
    for (let left = PATIENCE_MS; ; ) {
      const res = await this.fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: cleanJson(body) });
      if (res.ok) return res;
      const wait = Number(res.headers.get("retry-after")) * 1000;
      if (res.status !== 429 || !(wait > 0) || wait > left) throw new ModelCallError(res.status, await res.text());
      await res.body?.cancel();
      left -= wait;
      await this.sleep(wait);
    }
  }
}

/** An answer's text as an API gives it: a string, or a list of parts with the thinking among them. */
type Content = string | { type: string; text?: string }[] | null;
const textOf = (content: Content | undefined) => (typeof content === "string" ? content : (content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join(""));

/** Why a model stops after a whole answer. `eos_token` is Text Generation Inference's word for it. */
const WHOLE = /^(end_turn|stop|stop_sequence|eos_token)$/;

/** The answer, if it is one. */
function whole(text: string, stop: string, limit?: number): string {
  if (!WHOLE.test(stop)) throw new IncompleteAnswer(cutShort(stop, limit));
  if (!text.trim()) throw new IncompleteAnswer("The model's answer was empty.");
  return text;
}

/** https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons */
function cutShort(stop: string, limit?: number): string {
  if (stop === "max_tokens" || stop === "length") return `The model's answer was cut off at ${limit ? `the limit of ${limit.toLocaleString("en")} tokens` : "its output limit"}.`;
  if (stop === "model_context_window_exceeded") return "The model's answer was cut off because its context window was full.";
  if (stop === "refusal") return "The model refused to answer.";
  if (stop === "content_filter") return "The provider's content filter stopped the answer.";
  return `The model stopped before its answer was finished (${stop.slice(0, 60)}).`;
}

/** An answer as far as it came. Without `stop` it broke off, and `error` is what the provider said about that. */
interface Answer {
  text: string;
  stop?: string;
  error?: string;
}

/** How an API gives its answer. A server may leave out why the model stopped: then only the text counts. */
interface Reading<Body, Event> {
  inOnePiece: (body: Body) => Answer;
  /** Adds what `event` says to the answer so far. */
  add: (event: Event, answer: Answer) => void;
}

interface MessageEvent {
  type: string;
  content_block?: { type: string; text?: string };
  delta?: { type?: string; text?: string; stop_reason?: string | null };
  error?: { type?: string };
}

const MESSAGES: Reading<{ content?: Content; stop_reason?: string | null }, MessageEvent> = {
  inOnePiece: (m) => ({ text: textOf(m.content), stop: m.stop_reason ?? "end_turn" }),
  add: (e, answer) => {
    if (e.type === "content_block_start" && e.content_block?.type === "text") answer.text += e.content_block.text ?? "";
    if (e.type === "content_block_delta" && e.delta?.type === "text_delta") answer.text += e.delta.text ?? "";
    if (e.type === "message_delta") answer.stop = e.delta?.stop_reason ?? answer.stop;
    if (e.type === "error") answer.error = e.error?.type?.slice(0, 60);
  },
};

interface Said {
  content?: Content;
  refusal?: string | null;
}
interface Completion {
  choices?: { message?: Said; delta?: Said; finish_reason?: string | null }[];
  /** What went wrong halfway a stream. Some servers only give the message. */
  error?: { type?: string; code?: string | number | null } | string;
}

const COMPLETIONS: Reading<Completion, Completion> = {
  inOnePiece: ({ choices: [choice] = [] }) => ({ text: textOf(choice?.message?.content), stop: choice?.message?.refusal ? "refusal" : (choice?.finish_reason ?? "stop") }),
  add: ({ choices: [choice] = [], error }, answer) => {
    answer.text += textOf(choice?.delta?.content);
    if (choice?.delta?.refusal) answer.stop = "refusal";
    // With an error, the reason only says that there was one.
    else if (choice?.finish_reason && !error) answer.stop ??= choice.finish_reason;
    if (error) answer.error = String((typeof error === "object" && (error.type ?? error.code)) || "error").slice(0, 60);
  },
};

/** Reads an answer to its end. A server that doesn't stream sends it in one piece. */
async function read<Body, Event>(res: Response, api: Reading<Body, Event>): Promise<Answer> {
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return api.inOnePiece((await res.json()) as Body);
  const answer: Answer = { text: "" };
  try {
    for await (const data of dataOf(res)) {
      if (data !== "[DONE]") api.add(JSON.parse(data) as Event, answer);
      else if (!answer.error) answer.stop ??= "stop";
    }
  } catch {
    // The connection broke. Whether the answer was whole by then shows in `stop`.
  }
  return answer;
}

/** The data of a stream's server-sent events. A completion's last one is `[DONE]`. */
async function* dataOf(res: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  const dataIn = (lines: string[]) => lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    yield* dataIn(lines);
  }
  yield* dataIn([rest]);
}

const trim = (u: string) => u.replace(/\/+$/, "");

/** A provider answered with an error. Its body can echo the prompt, so logs and spans use `logMessage`, which has only the status. */
export class ModelCallError extends Error {
  override name = "ModelCallError";
  readonly logMessage: string;
  constructor(readonly status: number, body: string) {
    super(`model call failed: ${status} ${body.slice(0, 500)}`);
    this.logMessage = `model call failed: ${status}`;
  }
}

async function ok(res: Response): Promise<unknown> {
  if (!res.ok) throw new ModelCallError(res.status, await res.text());
  return res.json();
}

/**
 * One small, unstreamed call straight to a provider, sent exactly the way the
 * gateway sends a run's calls (same request, same credentials). For "Test
 * connection": it never goes through a run's key or budget.
 */
export async function completeDirect(
  route: UpstreamRoute,
  prompt: { system: string; user: string; maxTokens?: number },
  o: { fetch?: typeof fetch; credentials: CloudCredentials; signal?: AbortSignal },
): Promise<string> {
  const anthropic = route.protocol === "anthropic";
  const max = prompt.maxTokens ?? 16;
  const json = anthropic
    ? { model: route.model, max_tokens: max, system: prompt.system, messages: [{ role: "user", content: prompt.user }] }
    : { model: route.model, messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }] };
  const body = new TextEncoder().encode(JSON.stringify(json));
  const up = await prepareUpstream(route, { method: "POST", path: anthropic ? "/v1/messages" : "/chat/completions", search: "", headers: { "content-type": "application/json" }, json, body }, o.credentials);
  // A redirect is an answer too: the key stays with the address it was typed for.
  let res = await (o.fetch ?? fetch)(up.url, { method: "POST", headers: up.headers, body: up.body, signal: o.signal, redirect: "manual" });
  if (up.adapt) res = await up.adapt(res);
  const out = (await ok(res)) as { content?: { type: string; text?: string }[]; choices?: { message?: { content?: string } }[] };
  return anthropic ? (out.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("") : (out.choices?.[0]?.message?.content ?? "");
}
