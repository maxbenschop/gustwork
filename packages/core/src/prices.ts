/** USD per million tokens. Cache prices default to 1.25× input (writes) and 0.1× input (reads). */
export interface Price {
  input: number;
  output: number;
  cacheWrite?: number;
  cacheRead?: number;
  /** Once a prompt is over `over` tokens, cached ones included, the whole request has these prices. */
  long?: Omit<Price, "long"> & { over: number };
}

/** OpenAI's and Google's prices for a long prompt: input counts double, output one and a half times. */
const tiered = (over: number, input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheRead,
  long: { over, input: input * 2, output: output * 1.5, cacheRead: cacheRead * 2 },
});
const gpt = (input: number, output: number, cacheRead: number) => tiered(272_000, input, output, cacheRead);

/**
 * The makers' own list prices, checked on December 27, 2026. The model gateway counts calls with
 * them (@gustwork/gateway, pricing.ts) and setup suggests a budget from them (setup.ts). Take them
 * from the maker's page only. A model that isn't here has no price, which is not the same as free.
 */
export const DEFAULT_PRICES: Record<string, Price> = {
  // https://platform.claude.com/docs/en/about-claude/pricing
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-mythos-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-mythos-5": { input: 10, output: 50 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  "claude-opus-4-1": { input: 15, output: 75 },
  "claude-opus-4": { input: 15, output: 75 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-4-5": { input: 3, output: 15 },
  "claude-sonnet-4": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  "claude-haiku-4-5": { input: 1, output: 5 },

  // https://developers.openai.com/api/docs/pricing, the Standard tier; the older Codex models are on their own pages.
  "gpt-6.3-astra": gpt(8, 40, 0.4),
  "gpt-6.2-astra": gpt(8, 40, 0.4),
  "gpt-6-astra": gpt(10, 50, 1),
  "gpt-6.2-sol": gpt(2, 10, 0.1),
  "gpt-6.1-sol": gpt(2, 10, 0.1),
  "gpt-6-sol": gpt(2, 10, 0.2),
  "gpt-6.1-terra": gpt(1, 5, 0.05),
  "gpt-6-luna": gpt(0.1, 0.5, 0.01),
  "gpt-5.6-sol": gpt(5, 30, 0.5),
  "gpt-5.6-terra": gpt(2, 12, 0.2),
  "gpt-5.6-luna": gpt(0.2, 1.2, 0.02),
  "gpt-5.5": gpt(5, 30, 0.5),
  // The pro models have no cheaper cached input.
  "gpt-5.5-pro": gpt(30, 180, 30),
  "gpt-5.4": gpt(2.5, 15, 0.25),
  "gpt-5.4-pro": gpt(30, 180, 30),
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25 },
  "gpt-5.3-codex": { input: 1.75, output: 14 },
  "gpt-5.2": { input: 1.75, output: 14 },
  "gpt-5.2-pro": { input: 21, output: 168, cacheRead: 21 },
  "gpt-5.2-codex": { input: 1.75, output: 14 },
  "gpt-5.1": { input: 1.25, output: 10 },
  "gpt-5.1-codex": { input: 1.25, output: 10 },
  "gpt-5.1-codex-max": { input: 1.25, output: 10 },
  "gpt-5": { input: 1.25, output: 10 },
  "gpt-5-codex": { input: 1.25, output: 10 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075 },

  // https://ai.google.dev/gemini-api/docs/pricing, and for Argon, 3.7 Flash, 3.5 Flash, 2.5 Pro and 2.5 Flash
  // https://cloud.google.com/vertex-ai/generative-ai/pricing
  "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2 },
  "gemini-4-argon": { input: 4, output: 20, cacheRead: 0.2 },
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  // From January 1, 2027; until then these three cost half.
  "gemini-3.8-flash": { input: 1.5, output: 7.5 },
  "gemini-3.7-flash": { input: 1.5, output: 7.5 },
  "gemini-3.6-flash": { input: 1.5, output: 7.5 },
  "gemini-3.5-flash": { input: 1.5, output: 9 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-3.1-pro-preview": tiered(200_000, 2, 12, 0.2),
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "gemini-3-flash-preview": { input: 0.5, output: 3 },
  "gemini-2.5-pro": tiered(200_000, 1.25, 10, 0.125),
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
};
