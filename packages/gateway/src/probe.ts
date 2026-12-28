import { ModelCallError } from "./chat";
import { prepareUpstream, type UpstreamRoute } from "./cloud";
import type { CloudCredentials } from "./credentials";

type Json = Record<string, unknown>;

const TASK = "You are a connection test. Reply with the single word OK.";
const ASK = "Reply with OK.";
const TOOL = { name: "noop", description: "Does nothing. A connection test never needs it." };
const NO_INPUT = { type: "object", properties: {} };

/** What an agent asks for, as small as it gets: Codex calls the Responses API, Claude Code the Messages API, both streamed and with tools. */
function agentCall({ protocol, model }: UpstreamRoute): { path: string; json: Json } {
  if (protocol === "anthropic") {
    return { path: "/v1/messages", json: { model, max_tokens: 64, system: TASK, messages: [{ role: "user", content: ASK }], tools: [{ ...TOOL, input_schema: NO_INPUT }], stream: true } };
  }
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: ASK }] }];
  return { path: "/responses", json: { model, instructions: TASK, input, tools: [{ type: "function", ...TOOL, parameters: NO_INPUT, strict: false }], tool_choice: "auto", store: false, stream: true } };
}

/**
 * One small call straight to a provider, to the endpoint an agent will use and sent the way the
 * gateway sends a run's calls. For "Test connection" (gustwork#403): it never goes through a run's
 * key or budget. Resolves once the model starts to answer, and hangs up there. A call that fails
 * throws a ModelCallError; its status is 200 when the provider accepted the call and then broke off.
 */
export async function probeAgent(route: UpstreamRoute, o: { fetch?: typeof fetch; credentials: CloudCredentials; signal?: AbortSignal }): Promise<void> {
  const { path, json } = agentCall(route);
  const body = new TextEncoder().encode(JSON.stringify(json));
  const up = await prepareUpstream(route, { method: "POST", path, search: "", headers: { "content-type": "application/json", accept: "text/event-stream" }, json, body }, o.credentials);
  // A redirect is an answer too: the key stays with the address it was typed for.
  let res = await (o.fetch ?? fetch)(up.url, { method: "POST", headers: up.headers, body: up.body, signal: o.signal, redirect: "manual" });
  if (up.adapt) res = await up.adapt(res);
  if (!res.ok) throw new ModelCallError(res.status, await res.text());
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop()!;
    // Leaving the loop, either way, cancels the answer.
    for (const line of lines) if (line.startsWith("data:") && answers(line.slice(5))) return;
  }
  throw new ModelCallError(200, "no streamed answer, which agents need");
}

/** Whether a stream's event is the model answering, not the stream opening. Throws the provider's words when the event is an error. */
function answers(data: string): boolean {
  let event: { type?: unknown; message?: unknown; error?: { message?: unknown }; response?: { error?: { message?: unknown } } } | null;
  try {
    event = JSON.parse(data);
  } catch {
    return false; // "[DONE]"
  }
  const type = String(event?.type);
  if (type === "error" || type === "response.failed") throw new ModelCallError(200, String((event?.error ?? event?.response?.error ?? event)?.message ?? "no details"));
  return /^(content_block_|message_(delta|stop)|response\.(?!created|queued|in_progress))/.test(type);
}
