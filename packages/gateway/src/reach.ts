import type { UpstreamRoute } from "./cloud";

type Json = Record<string, unknown>;
type Protocol = UpstreamRoute["protocol"];

/*
 * What a model call makes the provider reach. A sandbox only reaches its allowed hosts, but the
 * provider opens every address a call names: an image by URL, a remote MCP server, a page to fetch.
 * A tricked agent could send a secret out as part of that address (gustwork#407). So unless the
 * sandbox's network is open, the gateway refuses a call that names one (`opensAddress`), and leaves
 * out or limits what agents ask for by themselves (`withinReach`).
 *
 * A call can also reach other models than the one it names, which is the run's. Their answers would
 * be counted at the run's model's price, or not at all. `withinReach` leaves out what asks them, for
 * every sandbox.
 *
 * Both look at the whole call. Media and tools also sit in messages, in a tool's result and in
 * changes to the tools halfway a conversation.
 */

/** What a provider doesn't act on: labels, a tool's schema and examples, and what a model wrote into a tool call (the Messages API; OpenAI's are text). */
const INERT = new Set(["metadata", "client_metadata", "parameters", "input_schema", "output_schema", "schema", "input_examples"]);
const inert = (key: string, owner: Json, protocol: Protocol) => INERT.has(key) || (protocol === "anthropic" && key === "input" && /tool_use$/.test(String(owner.type)));

/** Keys that hold an address to read from: `image_url`, `file_url`, Mistral's `document_url`, Google's `file_uri`. A plain `url` only says where something was found. */
const ADDRESS = /[a-z](_url|_uri|Url|Uri)$/;
const DATA = /^\s*data:/i;
const SCHEME = /^\s*[a-z][a-z0-9+.-]*:\/\//i;

/** The beta features of remote MCP servers and of fetching pages. */
const BETAS = /^(mcp-client|web-fetch)-/i;

/**
 * What in this call makes the provider open an address, or undefined. `betas` is the call's
 * `anthropic-beta` header; Bedrock takes them in the body instead. Names at most the address's host:
 * the rest may be what somebody tries to get out.
 */
export function opensAddress(call: Json, protocol: Protocol, betas = ""): string | undefined {
  const beta = [...betas.split(","), ...[call.anthropic_beta].flat()].map((b) => String(b ?? "").trim()).find((b) => BETAS.test(b));
  if (beta) return `the beta feature ${beta.slice(0, 60)}`;
  const find = (value: unknown): string | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const part = value as Json;
    const named = namedBy(part);
    if (named) return named;
    for (const [key, inner] of Object.entries(part)) {
      const found = inert(key, part, protocol) ? undefined : find(inner);
      if (found) return found;
    }
    return undefined;
  };
  return find(call);
}

/** What `part` itself makes the provider open, in words. */
function namedBy(part: Json): string | undefined {
  if (part.type === "mcp" || part.type === "mcp_toolset" || filled(part.mcp_servers)) return "a remote MCP server";
  if (/^web_fetch(_\d|$)/.test(String(part.type))) return "the provider's web fetch tool";
  // A provider's containers have no network unless the call opens it.
  if (part.network_policy && (part.network_policy as Json).type !== "disabled") return "a container with a network";
  // Azure's "On Your Data".
  if (filled(part.data_sources)) return "a data source of its own";
  const media = mediaBy(part);
  return media && `an image or file from a URL${hostOf(media)}`;
}

/** The address `part` gives for an image, a recording or a file. */
function mediaBy(part: Json): string | undefined {
  for (const [key, value] of Object.entries(part)) {
    const inner = value as { url?: unknown; data?: unknown } | null;
    if (key === "source" && typeof inner?.url === "string") return inner.url;
    const given = inner?.url ?? value;
    if (ADDRESS.test(key) && typeof given === "string" && given && !DATA.test(given)) return given;
    // Google takes an address in place of a recording's bytes, LiteLLM in place of a file's id.
    const instead = key === "input_audio" ? inner?.data : key === "file_id" || key === "file_data" ? value : undefined;
    if (typeof instead === "string" && SCHEME.test(instead)) return instead;
  }
  return undefined;
}

const filled = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v));

function hostOf(address: string): string {
  try {
    return ` (${new URL(address).host.slice(0, 100)})`;
  } catch {
    return "";
  }
}

/**
 * Tools that can't open an address, as their makers describe them: they run in the sandbox, work on
 * what the provider has, or run code without a network. Anthropic's search is among them: it takes
 * words, and opens no page.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference
 * https://code.claude.com/docs/en/tools-reference#websearch-tool-behavior
 * https://developers.openai.com/api/docs/guides/tools
 */
const INSIDE: Record<Protocol, RegExp> = {
  anthropic: /^(custom|tool_search_tool_\w+|(bash|text_editor|memory|computer|computer_toolset|browser_toolset|wait|web_search|code_execution)_\d+)$/,
  openai: /^(function|custom|namespace|tool_search|programmatic_tool_calling|apply_patch|shell|local_shell|computer|computer_use_preview|code_interpreter|file_search|video_read|clock)$/,
};

/**
 * Fields with which another model may answer, and presets that can set one. `fallbacks` is the
 * Messages API's, and LiteLLM's and OpenRouter's too; the next four are OpenRouter's, the last two LiteLLM's.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback
 * https://openrouter.ai/docs/guides/routing/model-fallbacks
 * https://openrouter.ai/docs/guides/features/presets
 * https://docs.litellm.ai/docs/proxy/reliability
 */
const OTHER_MODELS = ["fallbacks", "models", "route", "preset", "plugins", "context_window_fallbacks", "content_policy_fallbacks"];

/** Tools that ask a model of their own: for advice, to do a part of the work, or to draw. */
const ASKS_ANOTHER = /^(advisor_\d+|image_generation|openrouter:(advisor|subagent|fusion|image_generation))$/;

/** Hears what was left out of a call, and why. Both are words for the run's log. */
export type LeftOut = (what: string, why: string) => void;

/**
 * Whether the provider says that its search can do without the live web. OpenAI's can be told to, and
 * Azure's always does. Another server with the same API may not know the setting.
 * https://developers.openai.com/api/docs/guides/tools-web-search#live-internet-access
 * https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/web-search#limitations
 */
function searchesOffline(route: UpstreamRoute): boolean {
  if (route.kind && route.kind !== "api") return route.kind === "azure_openai";
  try {
    return /(^|\.)api\.openai\.com$/.test(new URL(route.baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * The call as `route`'s provider may get it, for a sandbox whose network is `open` or not. OpenAI's
 * search opens pages, so it is limited to the ones OpenAI has already, or left out where that can't
 * be. A tool the gateway doesn't know may open anything, so it is left out too. What asks another
 * model is always left out, and the run's own model answers.
 */
export function withinReach(call: Json, route: UpstreamRoute, open: boolean, leftOut: LeftOut): Json {
  const { protocol } = route;
  const openai = protocol === "openai";
  const tool = (t: Json): Json | undefined => {
    const type = String(t.type ?? "");
    if (ASKS_ANOTHER.test(type)) return void leftOut(toolCalled(type), "it asks another model than the run's");
    if (open) return t;
    if (openai && /^web_search(_\d|$)/.test(type)) {
      const { indexed_web_access: _indexed, ...search } = t;
      return searchesOffline(route) ? { ...search, external_web_access: false } : undefined;
    }
    // The older search ignores that setting.
    if (openai && type.startsWith("web_search_preview")) return undefined;
    // In the Messages API, a tool without a type is one of the agent's own.
    if (INSIDE[protocol].test(type) || (!openai && !type)) return t;
    return void leftOut(toolCalled(type || Object.keys(t)[0] || "no type"), "Gustwork doesn't know what it can reach");
  };
  const isTool = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  /** A copy of `value` without those tools, and without what only brings one. JSON has no undefined of its own. */
  const walk = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) {
      return value.flatMap((v) => {
        const kept = key === "tools" && isTool(v) ? tool(v) : v;
        const inner = kept === undefined ? undefined : walk(kept);
        return inner === undefined ? [] : [inner];
      });
    }
    if (!value || typeof value !== "object") return value;
    const out: Json = {};
    for (const [k, v] of Object.entries(value)) {
      const kept = k === "definition" && isTool(v) ? tool(v) : v;
      const inner = kept === undefined || inert(k, value as Json, protocol) ? kept : walk(kept, k);
      if (inner === undefined) return undefined;
      out[k] = inner;
    }
    return out;
  };
  const rest = { ...call };
  const drop = (field: string, why?: string) => {
    if (why && filled(rest[field])) leftOut(`"${field}"`, why);
    delete rest[field];
  };
  for (const field of OTHER_MODELS) drop(field, "a run only uses its own model");
  // Such an answer comes without what it cost, and a run's key can't fetch the rest of it later.
  drop("background", "nobody could count what such a call uses");
  // Chat Completions' search has no mode without the live web.
  if (!open) drop("web_search_options");
  return walk(rest) as Json;
}

/** The agent chooses the name, so a long one is cut. */
const toolCalled = (type: string) => `the provider's tool "${type.slice(0, 60)}"`;
