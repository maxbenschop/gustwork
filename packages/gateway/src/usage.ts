import { NO_TERMS, NO_USAGE, type Terms, type Usage } from "./pricing";

type Json = Record<string, unknown>;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);

const inputDetails = (u: Json) => obj(u.prompt_tokens_details) ?? obj(u.input_tokens_details);

/**
 * `u` and what its totals leave out: summaries the provider made of a long conversation on the way.
 * https://platform.claude.com/docs/en/build-with-claude/compaction-threshold#understanding-usage
 */
const withSummaries = (u: Json): Json[] => [u, ...(Array.isArray(u.iterations) ? u.iterations : []).flatMap((i) => (obj(i)?.type === "compaction" ? [i as Json] : []))];

/** Reads one `usage` object from any of the shapes the Anthropic and OpenAI APIs use. */
export function readUsage(u: Json): Usage {
  const sum = { ...NO_USAGE };
  for (const next of withSummaries(u).map(readTotals)) for (const k of Object.keys(sum) as (keyof Usage)[]) sum[k] += next[k];
  return sum;
}

function readTotals(u: Json): Usage {
  const details = inputDetails(u);
  const openaiCached = num(details?.cached_tokens);
  const openaiWritten = num(details?.cache_write_tokens);
  const anthropic = "cache_creation_input_tokens" in u || "cache_read_input_tokens" in u;
  // OpenAI counts cached tokens inside the prompt total; Anthropic reports them separately.
  const input = num(u.input_tokens ?? u.prompt_tokens);
  // Gemini leaves its thinking out of `completion_tokens`: it is only in the total.
  const completion = Math.max(num(u.completion_tokens), num(u.total_tokens) - num(u.prompt_tokens));
  return {
    inputTokens: anthropic ? input : Math.max(0, input - openaiCached - openaiWritten),
    outputTokens: "completion_tokens" in u ? completion : num(u.output_tokens),
    cacheWriteTokens: anthropic ? num(u.cache_creation_input_tokens) : openaiWritten,
    cacheReadTokens: anthropic ? num(u.cache_read_input_tokens) : openaiCached,
  };
}

/** What one response says about its price beside its tokens. OpenAI says how it was served, and what its tools used, next to `usage`. */
function readTerms(response: Json): Terms {
  const u = obj(response.usage) ?? {};
  const word = (v: unknown) => (typeof v === "string" ? v : undefined);
  const long = (part: Json) => num(obj(part.cache_creation)?.ephemeral_1h_input_tokens) + num(obj(inputDetails(part)?.cache_write_tokens_details)?.ttl_12h_tokens);
  return {
    longWrites: withSummaries(u).reduce((sum, part) => sum + long(part), 0),
    searches: num(obj(u.server_tool_use)?.web_search_requests) + num(obj(obj(response.tool_usage)?.web_search)?.num_requests),
    speed: word(u.speed),
    geo: word(u.inference_geo),
    tier: word(response.service_tier),
  };
}

/** One response body or stream event, and the response it carries. */
const responsesIn = (event: Json): Json[] => [event, obj(event.message), obj(event.response)].filter((r): r is Json => !!r);

/**
 * Collects token usage from a model response as it streams past: a JSON body,
 * or server-sent events (Anthropic `message_start`/`message_delta`, OpenAI
 * chat chunks with `include_usage`, Responses API `response.completed`).
 * Streams report running totals, so each number keeps its largest value, and
 * each word its last one.
 */
export class UsageMeter {
  private buf = "";
  private sse = false;
  private usage: Usage = { ...NO_USAGE };
  private found: Terms = { ...NO_TERMS };
  private static readonly MAX_BUFFER = 8 << 20;

  constructor(contentType = "") {
    this.sse = contentType.includes("text/event-stream");
  }

  push(chunk: Buffer | string) {
    this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!this.sse) {
      // A JSON body is parsed once it is complete; cap what we hold on to.
      if (this.buf.length > UsageMeter.MAX_BUFFER) this.buf = "";
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      this.line(this.buf.slice(0, nl));
      this.buf = this.buf.slice(nl + 1);
    }
  }

  result(): Usage {
    if (this.sse) this.line(this.buf);
    else this.take(this.buf);
    this.buf = "";
    return { ...this.usage };
  }

  /** What else the answer said about its price. Complete once `result` was asked for. */
  terms(): Terms {
    return { ...this.found };
  }

  private line(raw: string) {
    const line = raw.trim();
    if (line.startsWith("data:")) this.take(line.slice(5).trim());
  }

  private take(text: string) {
    if (!text || text === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const event = obj(parsed);
    if (!event) return;
    for (const r of responsesIn(event)) {
      const next = readUsage(obj(r.usage) ?? {});
      for (const k of Object.keys(next) as (keyof Usage)[]) this.usage[k] = Math.max(this.usage[k], next[k]);
      const { longWrites, searches, speed, geo, tier } = readTerms(r);
      const so = this.found;
      this.found = { longWrites: Math.max(so.longWrites, longWrites), searches: Math.max(so.searches, searches), speed: speed ?? so.speed, geo: geo ?? so.geo, tier: tier ?? so.tier };
    }
  }
}
