import { DEFAULT_PRICES, type Price } from "@gustwork/core/prices";
import type { ProviderKind, ProviderSettings } from "@gustwork/core/provider-kinds";

export { DEFAULT_PRICES, type Price };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens written to the provider's cache: Anthropic `cache_creation_input_tokens`, OpenAI `cache_write_tokens`. */
  cacheWriteTokens: number;
  /** Prompt tokens served from the cache: Anthropic `cache_read_input_tokens`, OpenAI `cached_tokens`. */
  cacheReadTokens: number;
}

export const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };

/** What an answer says about its price beside its tokens. */
export interface Terms {
  /** The part of its cache writes that stays longer than usual: an hour at Anthropic, twelve at OpenAI. */
  longWrites: number;
  /** The searches of the web that were done for it. */
  searches: number;
  /** How it was served: Anthropic's `speed` and `inference_geo`, OpenAI's `service_tier`. */
  speed?: string;
  geo?: string;
  tier?: string;
}

export const NO_TERMS: Terms = { longWrites: 0, searches: 0 };

/**
 * The name a model has in its maker's price list. Bedrock's `us.anthropic.claude-sonnet-4-6-20260101-v1:0`
 * (also at the end of an inference profile ARN) and Vertex's `claude-sonnet-4-6@20260101` are both
 * `claude-sonnet-4-6`; so is a version with a date (`claude-haiku-4-5-20251001`, `gpt-5.5-2026-04-23`)
 * or its publisher in front (`google/gemini-4-neon`). Other names come back unchanged.
 */
export function vendorModelName(model: string): string {
  const id = model.slice(model.lastIndexOf("/") + 1);
  const m =
    /^(?:[a-z-]+\.)?anthropic\.(claude-[a-z0-9.-]+?)(?:-v\d+(?::\d+)?)?$/.exec(id) ??
    /^(claude-[a-z0-9.-]+)@[\w-]+$/.exec(id) ??
    /^(?:google\/|models\/)?((?:claude|gpt|gemini)-[a-z0-9.-]+)$/.exec(model);
  return m ? m[1]!.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") : model;
}

/** What Google Cloud and Amazon Bedrock charge the same for everywhere. */
const NO_PREMIUM = new Set(["claude-opus-4-1", "claude-opus-4", "claude-sonnet-4", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]);

/**
 * Whether a call has to stay in a region or a geography. From Claude 4.5 and Gemini 3 on, that costs
 * 10 percent more than Google's `global` location and Bedrock's `global.` profiles, except in AWS GovCloud.
 * So do OpenAI's addresses for one region (`eu.api.openai.com`), from GPT-5.4 on:
 * https://platform.claude.com/docs/en/about-claude/pricing#cloud-platform-pricing
 * https://cloud.google.com/vertex-ai/generative-ai/pricing
 * https://developers.openai.com/api/docs/guides/data-residency
 */
function regional(model: string, name: string, { kind, settings, baseUrl = "" }: PricedBy): boolean {
  if (NO_PREMIUM.has(name)) return false;
  if (kind === "vertex") return settings?.region !== "global";
  if (kind === "bedrock") return !/(?:^|\/)global\./.test(model) && !settings?.region?.startsWith("us-gov-");
  return /^gpt-(5\.[4-9]|[6-9])/.test(name) && /^https:\/\/[a-z]{2}\.api\.openai\.com(\/|$)/.test(baseUrl);
}

/** `price` times 1.1. */
function withPremium<P extends Price>(price: P): P {
  const up = (n: number) => Number((n * 1.1).toPrecision(12));
  return {
    ...price,
    input: up(price.input),
    output: up(price.output),
    ...(price.cacheWrite === undefined ? {} : { cacheWrite: up(price.cacheWrite) }),
    ...(price.cacheRead === undefined ? {} : { cacheRead: up(price.cacheRead) }),
    ...(price.long ? { long: withPremium(price.long) } : {}),
  };
}

/** The parts of a provider that a built-in price depends on. */
export interface PricedBy {
  kind?: ProviderKind;
  settings?: ProviderSettings;
  baseUrl?: string;
}

/**
 * The provider's own price for `model`, else the maker's list price, also for a
 * cloud's name of a listed model, at what `cloud` charges for where it sends the
 * call. Undefined when none is known: such a call has no cost, not a cost of 0.
 */
export function priceFor(model: string, custom: Record<string, Price> = {}, cloud: PricedBy = {}): Price | undefined {
  if (custom[model]) return custom[model];
  const name = vendorModelName(model);
  const price = DEFAULT_PRICES[model] ?? DEFAULT_PRICES[name];
  return price && regional(model, name, cloud) ? withPremium(price) : price;
}

/** The models a provider lists that have no price, so nothing in dollars can count them (gustwork#398). */
export const unpricedModels = (p: PricedBy & { models: readonly string[]; prices?: Record<string, Price> }): string[] => p.models.filter((m) => !priceFor(m, p.prices, p));

/** What a call costs on top of its tokens at the usual price. */
export interface Surcharge {
  /** How many times the usual price its tokens cost. */
  times: number;
  /** Cache writes to add, for those that stay longer. */
  writes: number;
  usd: number;
}

const NO_SURCHARGE: Surcharge = { times: 1, writes: 0, usd: 0 };

/** A search of the web, at Anthropic as well as OpenAI. What it finds counts as input. */
const SEARCH_USD = 10 / 1000;

/** What OpenAI's other tiers cost, as a multiple of Standard. Its answers call Fast mode `priority`. */
function timesStandard(name: string, tier: string | undefined): number {
  if (tier === "flex") return 0.5;
  // From March 1, 2027; until then half of that for GPT-6.2.
  if (tier === "ultrafast") return 6;
  if (tier !== "priority") return 1;
  return name.startsWith("gpt-5.5") ? 2.5 : name.startsWith("gpt-4.1") ? 1.75 : name.startsWith("gpt-4o") ? 1.7 : 2;
}

/**
 * What Anthropic and OpenAI charge for the way they served a call to `model`. It comes on top of a
 * price that somebody set too, since that is for the usual way. Nothing for another maker's model:
 * nobody here knows what its server means by the same words.
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://developers.openai.com/api/docs/pricing
 */
export function surcharge(model: string, t: Terms): Surcharge {
  const name = vendorModelName(model);
  const usd = t.searches * SEARCH_USD;
  // Writing to the cache costs 1.25 times the input price. For an hour, at Anthropic, that is 2 times, and for twelve, at OpenAI, 2.5.
  if (name.startsWith("claude-")) return { times: (t.speed === "fast" ? 2 : 1) * (t.geo === "us" ? 1.1 : 1), writes: t.longWrites * 0.6, usd };
  if (/^gpt-\d/.test(name)) return { times: timesStandard(name, t.tier), writes: t.longWrites, usd };
  return NO_SURCHARGE;
}

/** Estimated cost in USD, or null when the model has no known price. */
export function costUsd(u: Usage, price: Price | undefined, more: Surcharge = NO_SURCHARGE): number | null {
  if (!price) return null;
  const { long } = price;
  const p = long && u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens > long.over ? long : price;
  const perM =
    u.inputTokens * p.input +
    u.outputTokens * p.output +
    (u.cacheWriteTokens + more.writes) * (p.cacheWrite ?? p.input * 1.25) +
    u.cacheReadTokens * (p.cacheRead ?? p.input * 0.1);
  return (perM / 1_000_000) * more.times + more.usd;
}

/**
 * Tokens that count against a run's token budget: everything the model
 * processed fresh plus everything it wrote. Cache reads are left out: an agent
 * re-sends its whole context every turn, and those re-reads are cheap.
 */
export const budgetTokens = (u: Usage) => u.inputTokens + u.cacheWriteTokens + u.outputTokens;

/**
 * Parses "model: input/output" lines (USD per million tokens), e.g.
 * `qwen3-coder: 0.2/0.8`. What reading from and writing to the prompt cache
 * costs may follow, each optional: `my-gpt: 2/10/0.1/2.5`. Throws on the first
 * bad line.
 */
export function parsePrices(text: string): Record<string, Price> {
  const out: Record<string, Price> = {};
  for (const raw of text.split(/\n|;/)) {
    const line = raw.trim();
    if (!line) continue;
    // A model's name may contain colons itself (Bedrock's `…-v1:0`, an ARN): the prices follow the last one.
    const m = /^(\S+?)\s*:\s*([\d.]+)\s*\/\s*([\d.]+)(?:\s*\/\s*([\d.]*))?(?:\s*\/\s*([\d.]+))?$/.exec(line);
    if (!m) throw new Error(`"${line}": write prices as "model: input/output" or "model: input/output/cached input/cache write", in USD per million tokens`);
    const [input, output, cacheRead, cacheWrite] = m.slice(2).map((n) => (n ? Number(n) : undefined));
    if ([input, output, cacheRead, cacheWrite].some(Number.isNaN)) throw new Error(`"${line}": prices must be numbers`);
    out[m[1]!] = { input: input!, output: output!, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) };
  }
  return out;
}

export const formatPrices = (prices: Record<string, Price>) =>
  Object.entries(prices)
    .map(([m, p]) => `${m}: ${p.input}/${p.output}${p.cacheRead !== undefined || p.cacheWrite !== undefined ? `/${p.cacheRead ?? ""}` : ""}${p.cacheWrite === undefined ? "" : `/${p.cacheWrite}`}`)
    .join("\n");
