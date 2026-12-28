import { CLOUD_KINDS, cloudEndpoint, cloudHostProblem, type ModelAccess, type ProviderKind, type ProviderSettings, secretProblem } from "@gustwork/core";
import { awsEncode, EventStreamDecoder, signAws } from "./aws";
import { type CloudCredentials, CredentialError } from "./credentials";

type Protocol = ModelAccess["protocol"];
type Json = Record<string, unknown>;

/** What `prepareUpstream` needs of a route. */
export interface UpstreamRoute {
  providerId: string;
  model: string;
  protocol: Protocol;
  kind?: ProviderKind;
  settings?: ProviderSettings;
  baseUrl: string;
  apiKey: string;
}

/** One call as the agent's client made it, on the gateway's own paths (`/v1/messages`, `/chat/completions`). */
export interface UpstreamCall {
  method: string;
  path: string;
  /** The query string, with its `?`, or "". */
  search: string;
  /** The request headers that are passed on (never the client's credentials). */
  headers: Record<string, string>;
  /** The parsed body of a model call, already naming the route's model. */
  json?: Json;
  body: Uint8Array;
}

export interface Upstream {
  url: string;
  headers: Record<string, string>;
  /** Text and not bytes: some versions of Node lose a 401 to a call with bytes, and only say "fetch failed" (https://github.com/nodejs/undici/issues/4910). */
  body?: string;
  /** The answer, when the gateway gives it itself and nothing is sent. */
  local?: Response;
  /** Turns the cloud's response into the one the agent's client expects. */
  adapt?: (res: Response) => Response | Promise<Response>;
}

const trim = (u: string) => u.replace(/\/+$/, "");
const BEDROCK_VERSION = "bedrock-2023-05-31";
const VERTEX_VERSION = "vertex-2023-10-16";

/**
 * Endpoints a cloud kind doesn't have, among those its protocol allows.
 * Vertex AI serves Gemini over Chat Completions only.
 */
export function cloudLacks(kind: ProviderKind | undefined, protocol: Protocol, path: string): boolean {
  return kind === "vertex" && protocol === "openai" && path === "/responses";
}

/**
 * The request the gateway sends for a call on a route: where, with which
 * credentials, and in which shape. For an "api" provider that is the call
 * itself with the real key. For the clouds the body and path are rewritten to
 * the cloud's own API and signed with its credentials, and `adapt` turns the
 * answer back, so the agent's client sees the Anthropic or OpenAI API either way.
 */
export async function prepareUpstream(route: UpstreamRoute, call: UpstreamCall, credentials: CloudCredentials, now: () => number = Date.now): Promise<Upstream> {
  const kind = route.kind ?? "api";
  const headers: Record<string, string> = { ...call.headers, "accept-encoding": "identity" };
  const unusable = secretProblem(kind, route.apiKey);
  if (unusable) throw new CredentialError(`its ${unusable}`);
  if (kind === "api") {
    if (route.protocol === "anthropic") {
      headers["anthropic-version"] ??= "2023-06-01";
      if (route.apiKey) headers["x-api-key"] = route.apiKey;
    } else if (route.apiKey) headers.authorization = `Bearer ${route.apiKey}`;
    // Anthropic's address is given with and without the /v1 that its paths start with already (gustwork#403).
    const base = route.protocol === "anthropic" ? trim(route.baseUrl).replace(/\/v1$/, "") : trim(route.baseUrl);
    return { url: `${base}${call.path}${call.search}`, headers, body: call.method === "GET" || call.method === "HEAD" ? undefined : new TextDecoder().decode(call.body) };
  }

  // Checked on every call, not only when the provider is saved: the credentials added below must only ever go to the cloud itself.
  const problem = cloudHostProblem(kind, route.baseUrl);
  if (problem) throw new Error(problem);
  if (cloudLacks(kind, route.protocol, call.path)) throw new Error(`${CLOUD_KINDS[kind].label} has no ${call.path} endpoint`);
  // The cloud APIs can't list what this route may use: the answer is the route's own model.
  if (call.method === "GET") return { url: route.baseUrl, headers, local: modelList(route, call.path) };
  const json = call.json;
  if (!json) throw new Error("a model call needs a JSON body");
  const settings = route.settings ?? {};
  const base = cloudEndpoint(kind, settings, route.baseUrl);
  headers["content-type"] = "application/json";
  const send = (payload: Json) => JSON.stringify(payload);

  if (kind === "bedrock") {
    const { model: _model, stream, ...rest } = json;
    const betas = (headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim()).filter(Boolean);
    for (const h of ["anthropic-beta", "anthropic-version", "user-agent"]) delete headers[h];
    const counting = call.path.endsWith("/count_tokens");
    const invoke: Json = { anthropic_version: BEDROCK_VERSION, ...(betas.length ? { anthropic_beta: betas } : {}), ...(counting ? { max_tokens: 1 } : {}), ...rest };
    const action = counting ? "count-tokens" : stream === true ? "invoke-with-response-stream" : "invoke";
    const body = counting ? send({ input: { invokeModel: { body: Buffer.from(JSON.stringify(invoke)).toString("base64") } } }) : send(invoke);
    const url = `${base}/model/${awsEncode(route.model)}/${action}`;
    headers.accept = action === "invoke-with-response-stream" ? "application/vnd.amazon.eventstream" : "application/json";
    const signed = signAws({ method: "POST", url, headers, body, credentials: await credentials.aws(route), region: settings.region ?? "", service: "bedrock", now: now() });
    return { url, headers: signed, body, adapt: counting ? bedrockCount : bedrockResponse };
  }

  if (kind === "vertex") {
    headers.authorization = `Bearer ${await credentials.google(route)}`;
    const scope = `${base}/v1/projects/${encodeURIComponent(settings.project ?? "")}/locations/${encodeURIComponent(settings.region ?? "")}`;
    if (route.protocol === "openai") {
      return { url: `${scope}/endpoints/openapi${call.path}`, headers, body: send({ ...json, model: route.model.includes("/") ? route.model : `google/${route.model}` }) };
    }
    delete headers["anthropic-version"];
    const models = `${scope}/publishers/anthropic/models`;
    if (call.path.endsWith("/count_tokens")) return { url: `${models}/count-tokens:rawPredict`, headers, body: send(json), adapt: anthropicErrors };
    const { model: _model, ...rest } = json;
    return { url: `${models}/${encodeURIComponent(route.model).replace(/%40/g, "@")}:${json.stream === true ? "streamRawPredict" : "rawPredict"}`, headers, body: send({ anthropic_version: VERTEX_VERSION, ...rest }), adapt: anthropicErrors };
  }

  // Azure OpenAI. The model is the deployment's name.
  if (settings.auth === "key") headers["api-key"] = route.apiKey;
  else headers.authorization = `Bearer ${await credentials.azure(route)}`;
  const v = settings.apiVersion;
  const url = !v
    ? `${base}/openai/v1${call.path}`
    : call.path === "/chat/completions"
      ? `${base}/openai/deployments/${encodeURIComponent(route.model)}/chat/completions?api-version=${encodeURIComponent(v)}`
      : `${base}/openai${call.path}?api-version=${encodeURIComponent(v)}`;
  return { url, headers, body: send(json) };
}

function modelList(route: UpstreamRoute, path: string): Response {
  const one = /\/models\/.+/.test(path);
  if (one && decodeURIComponent(path.slice(path.indexOf("/models/") + 8)) !== route.model) {
    return Response.json(route.protocol === "anthropic" ? anthropicError(404, "this run has no such model") : { error: { message: "this run has no such model", type: "not_found_error", code: "model_not_found" } }, { status: 404 });
  }
  if (route.protocol === "anthropic") {
    const m = { type: "model", id: route.model, display_name: route.model, created_at: "1970-01-01T00:00:00Z" };
    return Response.json(one ? m : { data: [m], has_more: false, first_id: m.id, last_id: m.id });
  }
  const m = { id: route.model, object: "model", created: 0, owned_by: route.kind ?? "api" };
  return Response.json(one ? m : { object: "list", data: [m] });
}

const ERROR_TYPES: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error", 529: "overloaded_error" };
const anthropicError = (status: number, message: string) => ({ type: "error", error: { type: ERROR_TYPES[status] ?? "api_error", message } });

const passed = (res: Response, contentType: string) => {
  const headers = new Headers({ "content-type": contentType });
  const id = res.headers.get("x-amzn-requestid") ?? res.headers.get("request-id");
  if (id) headers.set("request-id", id);
  const retry = res.headers.get("retry-after");
  if (retry) headers.set("retry-after", retry);
  return headers;
};

/** The cloud's own words for an error, out of whichever JSON shape it used. */
function errorMessage(text: string): string {
  try {
    const j = JSON.parse(text) as { message?: unknown; Message?: unknown; error?: { message?: unknown } };
    const m = j.message ?? j.Message ?? j.error?.message;
    if (typeof m === "string" && m) return m;
  } catch {
    // Not JSON: the text itself.
  }
  return text.slice(0, 1000) || "no details";
}

/** Errors in Anthropic's shape, whoever wrote them: AWS answers `{"message"}`, Google `{"error":{"message"}}`. */
async function anthropicErrors(res: Response): Promise<Response> {
  if (res.ok) return res;
  const text = await res.text().catch(() => "");
  try {
    if ((JSON.parse(text) as { type?: unknown }).type === "error") return new Response(text, { status: res.status, headers: passed(res, "application/json") });
  } catch {
    // Wrapped below.
  }
  return new Response(JSON.stringify(anthropicError(res.status, errorMessage(text))), { status: res.status, headers: passed(res, "application/json") });
}

/** Bedrock's CountTokens answers `{"inputTokens": n}`. */
async function bedrockCount(res: Response): Promise<Response> {
  if (!res.ok) return anthropicErrors(res);
  const j = (await res.json().catch(() => ({}))) as { inputTokens?: unknown };
  return Response.json({ input_tokens: typeof j.inputTokens === "number" ? j.inputTokens : 0 }, { headers: passed(res, "application/json") });
}

/**
 * Bedrock answers a streamed call in AWS's binary event stream, each event
 * carrying one Anthropic stream event as base64. They are written back out as
 * the server-sent events Anthropic's own API sends.
 */
function bedrockResponse(res: Response): Response | Promise<Response> {
  if (!res.ok) return anthropicErrors(res);
  if (!(res.headers.get("content-type") ?? "").includes("vnd.amazon.eventstream") || !res.body) return res;
  const source = res.body as unknown as AsyncIterable<Uint8Array>;
  const encoder = new TextEncoder();
  const sse = (event: string, data: string) => encoder.encode(`event: ${event}\ndata: ${data}\n\n`);
  const events = async function* () {
    const decoder = new EventStreamDecoder();
    for await (const chunk of source) {
      for (const message of decoder.push(chunk)) {
        const payload = message.payload.toString("utf8");
        if (message.headers[":message-type"] !== "event") {
          const status = /throttling/i.test(message.headers[":exception-type"] ?? "") ? 429 : /unavailable|overload/i.test(message.headers[":exception-type"] ?? "") ? 529 : 500;
          yield sse("error", JSON.stringify(anthropicError(status, errorMessage(payload))));
          continue;
        }
        let bytes: unknown;
        try {
          bytes = (JSON.parse(payload) as { bytes?: unknown }).bytes;
        } catch {
          continue;
        }
        if (typeof bytes !== "string") continue;
        const data = Buffer.from(bytes, "base64").toString("utf8");
        let type = "message";
        try {
          const t = (JSON.parse(data) as { type?: unknown }).type;
          if (typeof t === "string") type = t;
        } catch {
          continue;
        }
        yield sse(type, data);
      }
    }
  };
  const it = events();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await it.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: () => void it.return(),
  });
  return new Response(body as unknown as ConstructorParameters<typeof Response>[0], { status: res.status, headers: passed(res, "text/event-stream") });
}
