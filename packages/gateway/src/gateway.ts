import { AsyncResource } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { formatUsd, noPriceReason, type ModelAccess, type ProviderKind, type ProviderSettings, redactSecrets } from "@gustwork/core";
import { cloudLacks, prepareUpstream, type UpstreamCall } from "./cloud";
import { CloudCredentials, CredentialError } from "./credentials";
import { NO_CREDIT } from "./explain";
import { budgetTokens, costUsd, NO_USAGE, priceFor, surcharge, type Price, type Usage } from "./pricing";
import { type LeftOut, opensAddress, withinReach } from "./reach";
import { UsageMeter } from "./usage";

/** Gateway URLs start with this path: `http://<gateway>/model/v1/messages`, `http://<gateway>/model/responses`. */
export const GATEWAY_PATH = "/model";

/** One provider and model a run's calls may go to. The first route is the run's model, the rest its fallbacks. */
export interface Route {
  providerId: string;
  providerName: string;
  model: string;
  protocol: ModelAccess["protocol"];
  /** What the provider is: an API endpoint (the default) or a cloud platform with its own request format and credentials. */
  kind?: ProviderKind;
  /** A cloud provider's region, project, API version and where its credentials come from. */
  settings?: ProviderSettings;
  /** As registered: `https://api.anthropic.com`, an OpenAI-compatible URL ending in /v1, or the cloud's endpoint. */
  baseUrl: string;
  /** The real provider key, or a cloud provider's stored secret. It stays in the worker. */
  apiKey: string;
  /** The provider's own prices; the built-in list fills in models it doesn't price. */
  prices?: Record<string, Price>;
}

export interface Budget {
  /** Input + cache-write + output tokens (cache reads are not counted). */
  tokens?: number;
  usd?: number;
}

/**
 * One request a run made through the gateway: the audit log row. Each try sent
 * to a provider is a row, and so is each request the gateway refused itself
 * (`attempt` 0, nothing sent upstream).
 */
export interface CallRecord {
  runId: string;
  userId: string | null;
  providerId: string;
  model: string;
  /** The model the agent asked for; differs from `model` after a fallback. */
  requestedModel: string;
  path: string;
  /**
   * Upstream HTTP status, or 0 when the provider could not be reached. For
   * refusals, the gateway's own status: 400 (no model), 402 (over budget),
   * 403 (another model), 404 (endpoint not allowed), 413 (body too large),
   * 429 (too many calls in flight, or no budget left next to them).
   */
  status: number;
  usage: Usage;
  costUsd: number | null;
  latencyMs: number;
  /** 1 for the first try on a route, 2+ for retries, 0 when the gateway refused the request. */
  attempt: number;
  /** True when this route is a fallback for the run's model. */
  fallback: boolean;
  /** The part of the run that made the call (see `GatewayGrant.setPhase`); undefined before the first phase. */
  phase?: string;
  error?: string;
  /**
   * The request and response bodies, cut to `GrantOptions.captureBodies` bytes each. Only when the
   * grant asks for them (the organization's "Store model call bodies", docs/data.md), and only
   * for calls that reached a provider and got an answer the client saw.
   */
  bodies?: { request: string; response: string; truncated: boolean };
}

/**
 * The functions are called for requests of the sandbox, but in the context the grant was made in:
 * what they read and record is the run's organization's (gustwork#455).
 */
export interface GrantOptions {
  runId: string;
  userId?: string | null;
  routes: Route[];
  budget?: Budget;
  /** Called for every upstream request. Errors are logged, never shown to the agent. */
  record: (call: CallRecord) => void | Promise<void>;
  /**
   * The run's calls moved to another route: to a fallback after `from` failed,
   * or back once an earlier route works again. Called once per change, not per call.
   */
  onFallback?: (e: { from: string; to: string; reason: string }) => void;
  /** Called once, when the run first goes over its budget. */
  onBudgetExceeded?: (reason: string) => void;
  /** Asked before each request to a route; a returned reason skips that route (for example a spent monthly provider budget). */
  preflight?: (route: Route) => string | undefined | Promise<string | undefined>;
  /** Keep up to this many bytes of each call's request and response body in `CallRecord.bodies`. Unset: metadata only. */
  captureBodies?: number;
  /**
   * The run's sandbox may reach any address itself. Unset, it only reaches its allowed hosts, and then
   * its provider may not open other addresses for it either (reach.ts, gustwork#407).
   */
  openNetwork?: boolean;
  /** Called once for each thing that is left out of the run's calls: a provider's tool that nobody here knows, or what asks another model. */
  onLeftOut?: LeftOut;
}

export interface Totals {
  usage: Usage;
  costUsd: number;
  calls: number;
}

/** A run's virtual key. Valid for that run's model until revoked. */
export interface GatewayGrant {
  readonly key: string;
  /** What the run's agent should use: the gateway at `origin` (e.g. `http://10.0.0.2:3128`), the run's model and the virtual key. */
  access(origin: string): ModelAccess;
  totals(): Totals;
  /** Why the run was stopped, once it went over budget. */
  exceeded(): string | undefined;
  /**
   * Names the part of the run making calls from now on ("implement", "review: security"),
   * so each recorded call says which step it paid for. The engine runs one phase at a time.
   */
  setPhase(phase: string): void;
  revoke(): void;
}

interface Entry extends GrantOptions {
  totals: Totals;
  phase?: string;
  exceeded?: string;
  /** Index of the route that served the last call. */
  active: number;
  /** Routes that just failed, skipped until `until` while a later route is available. */
  down: Map<number, { until: number; reason: string }>;
  /** What `onLeftOut` has heard of. */
  leftOut: Set<string>;
  /** Calls being served right now, and what they may still spend (see `reserve`). */
  inFlight: number;
  reserved: { tokens: number; usd: number };
}

export interface GatewayOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Retries per route before falling back (default 2, so three tries). */
  retries?: number;
  /** First retry delay; doubles each time (default 500 ms). */
  backoffMs?: number;
  /** How long a failed route is skipped before it is tried again (default 60 s). */
  cooldownMs?: number;
  /** Calls one run may have in flight at once; more get 429 (default 8). */
  maxInFlight?: number;
  maxBodyBytes?: number;
  /** Where cloud providers' credentials come from (Bedrock, Vertex AI, Azure OpenAI). */
  credentials?: CloudCredentials;
}

/** Output tokens assumed for a call that sets no limit of its own. */
const DEFAULT_MAX_OUTPUT = 4096;

/**
 * What a call may spend, decided before it is sent: its prompt (about 4 bytes
 * a token) plus the most it may write. Cache reads are not known up front and
 * don't count against the token budget anyway.
 */
export function estimateCall(json: Record<string, unknown>, bodyBytes: number, price: Price | undefined): { tokens: number; usd: number } {
  const max = [json.max_tokens, json.max_output_tokens, json.max_completion_tokens].find((v): v is number => typeof v === "number" && v > 0);
  const usage = { ...NO_USAGE, inputTokens: Math.ceil(bodyBytes / 4), outputTokens: max ?? DEFAULT_MAX_OUTPUT };
  return { tokens: usage.inputTokens + usage.outputTokens, usd: costUsd(usage, price) ?? 0 };
}

type Protocol = ModelAccess["protocol"];

/**
 * The only endpoints a run's key may call, relative to the provider's base
 * URL. Model calls must name the run's model at the top level of their JSON
 * body. Everything else (batches, files, fine-tuning, admin) works on the
 * provider account rather than this run, would skip the model lock and the
 * budget, and gets 404.
 */
const ENDPOINTS: Record<Protocol, { method: "GET" | "POST"; path: RegExp; model: boolean }[]> = {
  anthropic: [
    { method: "POST", path: /^\/v1\/messages$/, model: true },
    { method: "POST", path: /^\/v1\/messages\/count_tokens$/, model: true },
    { method: "GET", path: /^\/v1\/models(\/[\w.:@-]+)?$/, model: false },
  ],
  openai: [
    { method: "POST", path: /^\/chat\/completions$/, model: true },
    { method: "POST", path: /^\/responses$/, model: true },
    { method: "GET", path: /^\/models(\/[\w.:@/-]+)?$/, model: false },
  ],
};

export function allowedEndpoint(protocol: Protocol, method: string, path: string) {
  return ENDPOINTS[protocol].find((e) => e.method === method && e.path.test(path));
}

// Statuses that mean "try again or elsewhere": timeouts, rate limits, server errors, Anthropic's 529 overloaded.
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529]);
// Request headers passed upstream. Credentials the sandbox sends are never among them.
const FORWARD = ["content-type", "accept", "anthropic-version", "anthropic-beta", "openai-beta", "user-agent"];
// Response headers we drop: hop-by-hop ones, and those fetch already undid (it decompresses).
const DROP = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie"]);

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const trim = (u: string) => u.replace(/\/+$/, "");

interface Failure {
  status: number;
  error: string;
  /** What the sandbox hears instead, when `error` says more than it should know. */
  told?: string;
  /** How long the provider asked to wait, in ms. */
  asked?: number;
  /** A 429 that doesn't pass: the account has no credit left. */
  noCredit?: boolean;
}

/** An answer of the gateway's own. A 429 names the seconds after which trying again can help, and none when it can't. */
class Refusal extends Error {
  constructor(readonly status: number, readonly kind: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}

/** The longest the gateway itself waits between two tries, in ms. */
const MAX_WAIT_MS = 20_000;
/** Seconds an agent should wait when nobody said how long. Codex tries five times, so this covers a limit per minute. */
const RETRY_AFTER = 15;

/**
 * Seconds after which a call that was limited can work, or undefined when waiting doesn't change
 * anything. Whole and at most 60: Claude Code gives up on a longer wait, and Codex waits as long as
 * it is told (gustwork#405).
 * https://code.claude.com/docs/en/llm-gateway-protocol#response-headers
 */
const retryAfter = (f: Failure) => (f.status === 429 && !f.noCredit ? Math.min(Math.max(Math.ceil((f.asked ?? RETRY_AFTER * 1000) / 1000), 1), 60) : undefined);

/**
 * The model gateway. Sandboxes never hold a provider key: each run gets a
 * virtual key that is valid only for that run's model, while the run lasts,
 * and within its budget. The gateway swaps it for the real key, retries and
 * falls back to the next configured model when a provider is down, meters
 * tokens from every response (streamed or not) and reports each call.
 *
 * It speaks the Anthropic Messages API and the OpenAI-compatible APIs (Chat
 * Completions and Responses): `<gateway>/model/<path>` goes to
 * `<provider base URL>/<path>`, for the paths in ENDPOINTS only. Calls to a
 * cloud provider (Bedrock, Vertex AI, Azure OpenAI) are rewritten to the
 * cloud's API and signed with its credentials (cloud.ts). A failed
 * route is skipped for a cooldown while a later one works, and each change of
 * route is reported once.
 */
export class ModelGateway {
  private grants = new Map<string, Entry>();
  private fetch: typeof fetch;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private credentials: CloudCredentials;

  constructor(private opts: GatewayOptions = {}) {
    this.credentials = opts.credentials ?? new CloudCredentials();
    this.fetch = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  grant(options: GrantOptions): GatewayGrant {
    const [primary, ...rest] = options.routes;
    if (!primary) throw new Error("a grant needs at least one route");
    const routes = [primary, ...rest.filter((r) => r.protocol === primary.protocol)];
    const key = `hly_${randomBytes(24).toString("hex")}`;
    const h = hash(key);
    const { record, preflight, onFallback, onBudgetExceeded, onLeftOut } = options;
    const inContext = {
      record: AsyncResource.bind(record),
      preflight: preflight && AsyncResource.bind(preflight),
      onFallback: onFallback && AsyncResource.bind(onFallback),
      onBudgetExceeded: onBudgetExceeded && AsyncResource.bind(onBudgetExceeded),
      onLeftOut: onLeftOut && AsyncResource.bind(onLeftOut),
    };
    const entry: Entry = { ...options, ...inContext, routes, totals: { usage: { ...NO_USAGE }, costUsd: 0, calls: 0 }, active: 0, down: new Map(), leftOut: new Set(), inFlight: 0, reserved: { tokens: 0, usd: 0 } };
    this.grants.set(h, entry);
    return {
      key,
      access: (origin) => ({
        model: primary.model,
        protocol: primary.protocol,
        baseUrl: `${trim(origin)}${GATEWAY_PATH}`,
        apiKey: key,
        ...(primary.kind && primary.kind !== "api" ? { platform: primary.kind } : {}),
        ...(options.openNetwork ? { openNetwork: true } : {}),
      }),
      totals: () => ({ ...entry.totals, usage: { ...entry.totals.usage } }),
      exceeded: () => entry.exceeded,
      setPhase: (phase) => void (entry.phase = phase),
      revoke: () => void (this.grants.get(h) === entry && this.grants.delete(h)),
    };
  }

  /** Serves origin-form requests (`POST /model/v1/messages`). Plug into the egress proxy's `direct` handler. */
  readonly handler = (req: IncomingMessage, res: ServerResponse): void => {
    const protocol = this.lookup(req)?.routes[0]!.protocol ?? (req.headers["x-api-key"] ? "anthropic" : "openai");
    this.handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (err instanceof Refusal) return fail(res, protocol, err.status, err.kind, err.message, err.retryAfter);
      // Whatever went wrong is the worker's: a database error, say, names its address and the query.
      console.error("[gateway] could not handle a model call:", err);
      fail(res, protocol, 502, "api_error", "the model gateway couldn't handle this call");
    });
  };

  private lookup(req: IncomingMessage): Entry | undefined {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const key = (req.headers["x-api-key"] as string | undefined) ?? bearer;
    return key ? this.grants.get(hash(key)) : undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://gateway");
    if (url.pathname !== GATEWAY_PATH && !url.pathname.startsWith(`${GATEWAY_PATH}/`)) throw new Refusal(404, "not_found_error", "not found");
    const entry = this.lookup(req);
    if (!entry) throw new Refusal(401, "authentication_error", "invalid or expired Gustwork run key");
    const primary = entry.routes[0]!;
    const path = url.pathname.slice(GATEWAY_PATH.length);
    const rest = `${path}${url.search}`;
    // Refusals are logged too, so the audit log shows what an agent tried and was denied.
    const refuse = async (status: number, kind: string, message: string, { requestedModel = primary.model, retryAfter }: { requestedModel?: string; retryAfter?: number } = {}) => {
      await this.record(entry, {
        runId: entry.runId,
        userId: entry.userId ?? null,
        providerId: primary.providerId,
        model: primary.model,
        requestedModel,
        path,
        status,
        usage: { ...NO_USAGE },
        costUsd: null,
        latencyMs: 0,
        attempt: 0,
        fallback: false,
        error: message,
      });
      return new Refusal(status, kind, message, retryAfter);
    };

    const endpoint = allowedEndpoint(primary.protocol, req.method ?? "", path);
    if (!endpoint || cloudLacks(primary.kind, primary.protocol, path)) throw await refuse(404, "not_found_error", `a run's key can't call ${req.method} ${path}`);
    let body: Buffer;
    try {
      body = endpoint.method === "GET" ? Buffer.alloc(0) : await readBody(req, this.opts.maxBodyBytes ?? 32 << 20);
    } catch (err) {
      if (err instanceof Refusal) throw await refuse(err.status, err.kind, err.message);
      throw err;
    }
    let json: Record<string, unknown> | undefined;
    if (endpoint.model) {
      try {
        const parsed: unknown = JSON.parse(body.toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
      } catch {
        // Handled below: a model call needs a JSON object.
      }
      if (typeof json?.model !== "string") throw await refuse(400, "invalid_request_error", "the request body must be a JSON object that names the model");
      if (json.model !== primary.model) {
        throw await refuse(403, "permission_error", `this run may only use ${primary.model}, not ${json.model}`, { requestedModel: json.model });
      }
      const outside = entry.openNetwork ? undefined : opensAddress(json, primary.protocol, String(req.headers["anthropic-beta"] ?? ""));
      if (outside) throw await refuse(400, "invalid_request_error", `${outside} is off for this run, because its sandbox only reaches allowed hosts`);
    }
    if (entry.exceeded) throw await refuse(402, "budget_exceeded", entry.exceeded);
    // Streamed chat completions only report usage when asked to.
    if (json?.stream === true && path === "/chat/completions") {
      json.stream_options = { ...(json.stream_options as object | undefined), include_usage: true };
    }

    /*
     * Usage is only known once a call has finished, so parallel calls could all
     * pass the budget check above. Each call reserves what it may spend; a
     * call that would not fit next to those still running waits (429, which
     * agents retry) until they settle. A call with nothing else in flight may
     * always go, so a run overshoots by at most one call, as when calls run one
     * after another.
     */
    const maxInFlight = this.opts.maxInFlight ?? 8;
    if (entry.inFlight >= maxInFlight) throw await refuse(429, "rate_limit_error", `this run already has ${maxInFlight} model calls in flight`, { retryAfter: RETRY_AFTER });
    const estimate = json ? estimateCall(json, body.length, priceOf(primary)) : { tokens: 0, usd: 0 };
    if (entry.inFlight > 0 && !fits(entry, estimate)) {
      throw await refuse(429, "rate_limit_error", "this run's other model calls may use the rest of its budget; try again when they finish", { retryAfter: RETRY_AFTER });
    }
    entry.inFlight++;
    entry.reserved.tokens += estimate.tokens;
    entry.reserved.usd += estimate.usd;
    try {
      await this.route(req, res, entry, json, body, path, url.search);
    } finally {
      entry.inFlight--;
      entry.reserved.tokens -= estimate.tokens;
      entry.reserved.usd -= estimate.usd;
    }
  }

  /** Sends one call along the run's routes: cooldowns, monthly-budget preflight, retries, fallback. */
  private async route(req: IncomingMessage, res: ServerResponse, entry: Entry, json: Record<string, unknown> | undefined, body: Buffer, path: string, search: string) {
    const abort = new AbortController();
    res.on("close", () => !res.writableFinished && abort.abort());
    const now = this.now();
    const cooling = (i: number) => {
      const d = entry.down.get(i);
      return d && d.until > now ? d : undefined;
    };
    let last: Failure | undefined;
    let reason: string | undefined;
    let spent = 0;
    // Seconds until the first of the routes that were only rate limited can work again.
    let wait: number | undefined;
    let resting = false;

    for (const [i, route] of entry.routes.entries()) {
      // A route that just failed is skipped while a later one is available, so an outage
      // costs one round of retries per cooldown, not one per call.
      const down = cooling(i);
      if (down && entry.routes.some((_, j) => j > i && !cooling(j))) {
        reason = down.reason;
        resting = true;
        continue;
      }
      const skip = unpriced(entry, route) ?? (await entry.preflight?.(route));
      if (skip) {
        reason = skip;
        last ??= { status: 503, error: skip };
        spent++;
        continue;
      }
      const sent = json && { ...withinReach(json, route, entry.openNetwork ?? false, (what, why) => this.leftOut(entry, what, why)), model: route.model };
      if (sent) body = Buffer.from(JSON.stringify(sent));
      const out = await this.tryRoute(req, res, entry, route, i > 0, { method: req.method ?? "GET", path, search, headers: forwarded(req), json: sent, body }, abort.signal);
      if (out === "done") {
        entry.down.delete(i);
        this.served(entry, i, reason);
        return;
      }
      entry.down.set(i, { until: this.now() + (this.opts.cooldownMs ?? 60_000), reason: out.error });
      last = out;
      reason = out.error;
      const after = retryAfter(out);
      if (after !== undefined) wait = Math.min(wait ?? after, after);
    }
    // Every route has used its monthly budget: that won't pass with a retry, so stop the run.
    if (spent === entry.routes.length) {
      this.stop(entry, reason!);
      throw new Refusal(402, "budget_exceeded", reason!);
    }
    const failed = `every configured model failed; last error: ${last!.told ?? last!.error}`;
    // A route that was left to rest is tried again on the next call.
    if (last!.noCredit && resting) wait ??= RETRY_AFTER;
    if (wait !== undefined) throw new Refusal(429, "rate_limit_error", failed, wait);
    // The clients' own word for it: Codex explains this one instead of calling it a rate limit.
    if (last!.noCredit) throw new Refusal(429, entry.routes[0]!.protocol === "openai" ? "insufficient_quota" : "billing_error", failed);
    throw new Refusal(last!.status >= 400 ? last!.status : 502, "api_error", failed);
  }

  /** Reports what was left out of a call, once, and no more than a few: the agent chooses a tool's name. */
  private leftOut(entry: Entry, what: string, why: string) {
    if (entry.leftOut.has(what) || entry.leftOut.size >= 10) return;
    entry.leftOut.add(what);
    try {
      entry.onLeftOut?.(what, why);
    } catch {
      // Reporting must never break the gateway.
    }
  }

  /** Reports a change of serving route, once: to a fallback, or back to an earlier route that works again. */
  private served(entry: Entry, i: number, reason: string | undefined) {
    if (entry.active === i) return;
    const from = entry.routes[entry.active]!;
    const to = entry.routes[i]!;
    entry.active = i;
    try {
      entry.onFallback?.({ from: label(from), to: label(to), reason: i > 0 && reason ? reason : `${label(to)} is available again` });
    } catch {
      // Reporting must never break the gateway.
    }
  }

  /** Tries one route with retries. Returns "done" once a response went to the client, or the last retryable failure. */
  private async tryRoute(
    req: IncomingMessage,
    res: ServerResponse,
    entry: Entry,
    route: Route,
    fallback: boolean,
    call: UpstreamCall,
    signal: AbortSignal,
  ): Promise<"done" | Failure> {
    const tries = (this.opts.retries ?? 2) + 1;
    let failure: Failure = { status: 0, error: "" };
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (attempt > 1) await this.sleep(failure.status === 429 && failure.asked !== undefined ? Math.min(failure.asked, MAX_WAIT_MS) : (this.opts.backoffMs ?? 500) * 2 ** (attempt - 2));
      const started = this.now();
      const base = { runId: entry.runId, userId: entry.userId ?? null, providerId: route.providerId, model: route.model, requestedModel: entry.routes[0]!.model, path: call.path, attempt, fallback };
      let upstream: Response;
      let secrets = [route.apiKey];
      try {
        // Prepared for every try: a signature is only valid for a few minutes, and credentials are refreshed as they expire.
        const up = await prepareUpstream(route, call, this.credentials, this.now);
        secrets = credentialsIn(up.headers);
        // A redirect is not followed: it would take the key to whatever address it names (gustwork#408).
        upstream = up.local ?? (await this.fetch(up.url, { method: call.method, headers: up.headers, body: up.body, signal, redirect: "manual" }));
        if (up.adapt) upstream = await up.adapt(upstream);
      } catch (err) {
        if (signal.aborted) {
          // The provider may already have processed (and billed) the request: keep it in the log.
          await this.record(entry, { ...base, status: 0, usage: { ...NO_USAGE }, costUsd: null, latencyMs: this.now() - started, error: "client disconnected before the response" });
          return "done";
        }
        const told = `${err instanceof CredentialError ? "no credentials for" : "could not reach"} ${route.providerName}`;
        const error = `${told}: ${redactSecrets(err instanceof Error ? err.message : String(err), secrets)}`;
        await this.record(entry, { ...base, status: 0, usage: { ...NO_USAGE }, costUsd: null, latencyMs: this.now() - started, error });
        failure = { status: 0, error, told };
        continue;
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        const error = `${route.providerName} redirected to another address (HTTP ${upstream.status}), which Gustwork doesn't follow`;
        await this.record(entry, { ...base, status: upstream.status, usage: { ...NO_USAGE }, costUsd: null, latencyMs: this.now() - started, error });
        return { status: upstream.status, error };
      }
      if (RETRYABLE.has(upstream.status)) {
        const said = redactSecrets(await upstream.text().catch(() => ""), secrets);
        const text = said.slice(0, 500);
        const error = `${route.providerName} answered ${upstream.status}${text ? `: ${text}` : ""}`;
        await this.record(entry, { ...base, status: upstream.status, usage: { ...NO_USAGE }, costUsd: null, latencyMs: this.now() - started, error });
        failure = { status: upstream.status, error, asked: askedWait(upstream.headers, this.now()), noCredit: upstream.status === 429 && NO_CREDIT.test(said) };
        continue;
      }

      // Success, or an error that is the request's fault: either way the client gets it as is, without the credentials if they are in it.
      const meter = new UsageMeter(upstream.headers.get("content-type") ?? "");
      const headers: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (!DROP.has(k)) headers[k] = redactSecrets(v, secrets);
      });
      res.writeHead(upstream.status, headers);
      let error: string | undefined;
      const limit = entry.captureBodies ?? 0;
      const kept: Buffer[] = [];
      let keptBytes = 0;
      let truncated = false;
      try {
        if (upstream.body) {
          const body = upstream.status >= 400 ? [Buffer.from(redactSecrets(await upstream.text(), secrets))] : secrets.reduce(without, upstream.body as unknown as AsyncIterable<Uint8Array>);
          for await (const chunk of body) {
            // Leaving the loop cancels the upstream body; what the meter saw so far is still recorded.
            if (res.destroyed) break;
            meter.push(Buffer.from(chunk));
            if (limit) {
              const room = limit - keptBytes;
              if (chunk.byteLength > room) truncated = true;
              if (room > 0) {
                const part = Buffer.from(chunk).subarray(0, room);
                kept.push(part);
                keptBytes += part.byteLength;
              }
            }
            if (!res.write(chunk)) await drainOrClose(res);
          }
        }
        if (res.destroyed) error = "client disconnected mid-response";
        else res.end();
      } catch (err) {
        error = `stream interrupted: ${err instanceof Error ? err.message : String(err)}`;
        res.destroy();
      }
      const usage = meter.result();
      const cost = costUsd(usage, priceOf(route), surcharge(route.model, meter.terms()));
      if (!error && upstream.status >= 400) error = `${route.providerName} answered ${upstream.status}`;
      let bodies: CallRecord["bodies"];
      if (limit) {
        const request = call.body ? Buffer.from(call.body) : Buffer.alloc(0);
        bodies = { request: request.subarray(0, limit).toString("utf8"), response: Buffer.concat(kept).toString("utf8"), truncated: truncated || request.byteLength > limit };
      }
      await this.record(entry, { ...base, status: upstream.status, usage, costUsd: cost, latencyMs: this.now() - started, error, ...(bodies ? { bodies } : {}) });
      return "done";
    }
    return failure;
  }

  private async record(entry: Entry, recorded: CallRecord) {
    const call: CallRecord = entry.phase === undefined || recorded.phase !== undefined ? recorded : { ...recorded, phase: entry.phase };
    const t = entry.totals;
    t.calls++;
    for (const k of Object.keys(t.usage) as (keyof Usage)[]) t.usage[k] += call.usage[k];
    t.costUsd += call.costUsd ?? 0;
    try {
      await entry.record(call);
    } catch (err) {
      console.error("[gateway] could not record a model call:", err);
    }
    const over = overBudget(t, entry.budget);
    if (over) this.stop(entry, over);
  }

  /** Refuses the run's calls from now on, and reports why once. */
  private stop(entry: Entry, reason: string) {
    if (entry.exceeded) return;
    entry.exceeded = reason;
    try {
      entry.onBudgetExceeded?.(reason);
    } catch {
      // Reporting must never break the gateway.
    }
  }
}

/** What `route`'s model costs, by its own provider's prices and where that sends the call. Undefined when nobody knows. */
const priceOf = (route: Route) => priceFor(route.model, route.prices, route);

/** Why a run with a budget in dollars can't use `route`: without a price its calls would all count as free (gustwork#398). */
function unpriced(entry: Entry, route: Route): string | undefined {
  const usd = entry.budget?.usd;
  return usd === undefined || priceOf(route) ? undefined : noPriceReason(route.model, `this run's cap of ${formatUsd(usd)}`);
}

/** Whether a call that may spend `est` fits in the run's budget next to the calls already in flight. */
function fits(entry: Entry, est: { tokens: number; usd: number }): boolean {
  const b = entry.budget;
  const used = budgetTokens(entry.totals.usage);
  if (b?.tokens !== undefined && used + entry.reserved.tokens + est.tokens > b.tokens) return false;
  if (b?.usd !== undefined && entry.totals.costUsd + entry.reserved.usd + est.usd > b.usd) return false;
  return true;
}

/** Why `t` is over `budget`, or undefined. */
export function overBudget(t: Totals, budget: Budget | undefined): string | undefined {
  const used = budgetTokens(t.usage);
  if (budget?.tokens !== undefined && used >= budget.tokens) {
    return `This run used ${used.toLocaleString("en")} tokens, its budget is ${budget.tokens.toLocaleString("en")}. It was stopped so it can't spend more.`;
  }
  if (budget?.usd !== undefined && t.costUsd >= budget.usd) {
    return `This run spent an estimated $${t.costUsd.toFixed(2)}, its budget is $${budget.usd.toFixed(2)}. It was stopped so it can't spend more.`;
  }
  return undefined;
}

const label = (r: Route) => `${r.model} (${r.providerName})`;

/** The request headers that go upstream. The route's credentials are added in `prepareUpstream`. */
function forwarded(req: IncomingMessage): Record<string, string> {
  const h: Record<string, string> = {};
  for (const k of FORWARD) {
    const v = req.headers[k];
    if (typeof v === "string") h[k] = v;
  }
  return h;
}

/** What a prepared call signs in with. None of it may come back to the sandbox, or end up in a log. */
const credentialsIn = (headers: Record<string, string>) =>
  ["x-api-key", "api-key", "authorization", "x-amz-security-token"].flatMap((k) => (headers[k] ? [headers[k].replace(/^Bearer /, "").trim()] : []));

/**
 * `body` with `secret` cut out, also where it is split over two parts. Not a short one: that may be a
 * word of the model's own, as the "not-needed" that some local servers take for a key.
 */
async function* without(body: AsyncIterable<Uint8Array>, secret: string): AsyncGenerator<Uint8Array> {
  if (secret.length < 20) return yield* body;
  const key = Buffer.from(secret);
  let held: Uint8Array = Buffer.alloc(0);
  for await (const part of body) {
    let bytes = Buffer.concat([held, part]);
    for (let at = bytes.indexOf(key); at >= 0; at = bytes.indexOf(key)) {
      yield Buffer.concat([bytes.subarray(0, at), Buffer.from("[REDACTED]")]);
      bytes = bytes.subarray(at + key.length);
    }
    // An end that could be the start of the key waits for the next part.
    let n = Math.min(key.length - 1, bytes.length);
    while (n > 0 && !bytes.subarray(-n).equals(key.subarray(0, n))) n--;
    held = bytes.subarray(bytes.length - n);
    if (bytes.length > n) yield bytes.subarray(0, bytes.length - n);
  }
  if (held.length) yield held;
}

/**
 * Waits until `res` can take more data or is gone. Waiting for `drain` alone
 * hangs forever when the client disconnects while its buffer is full, and the
 * call would then never be recorded or counted against the budget.
 */
function drainOrClose(res: ServerResponse): Promise<void> {
  if (res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

/** How long a provider asks to wait, in ms: `retry-after-ms` (OpenAI, Azure), else `retry-after`, in seconds or as a date. */
function askedWait(headers: Headers, now: number): number | undefined {
  const ms = headers.get("retry-after-ms");
  const v = headers.get("retry-after");
  const asked = ms ? Number(ms) : v ? (Number.isFinite(Number(v)) ? Number(v) * 1000 : Date.parse(v) - now) : NaN;
  return Number.isFinite(asked) ? Math.max(asked, 0) : undefined;
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Refusal(413, "request_too_large", `request body is larger than ${max} bytes`));
        req.destroy();
      } else parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

/** An error in the format the agent's client understands. `retryAfter`: see `Refusal`. */
function fail(res: ServerResponse, protocol: ModelAccess["protocol"], status: number, type: string, message: string, retryAfter?: number) {
  const body =
    protocol === "anthropic" ? { type: "error", error: { type, message: `Gustwork: ${message}` } } : { error: { message: `Gustwork: ${message}`, type, code: type } };
  // Codex tries a 429 again only with the first header; the second keeps Claude Code from trying one that won't pass.
  const again: Record<string, string> = retryAfter !== undefined ? { "retry-after": String(retryAfter) } : status === 429 ? { "x-should-retry": "false" } : {};
  res.writeHead(status, { "content-type": "application/json", connection: "close", ...again }).end(JSON.stringify(body));
}
