import { AsyncResource } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { LocalHandler } from "./proxy";

/**
 * The host sandboxes reach MCP servers on: `http://mcp.gustwork.internal/<server>`.
 * Like the git gateway it exists only inside the egress proxy, so the sandbox
 * needs only its proxy lease. The real servers (and their credentials) are
 * never reachable from the sandbox.
 */
export const MCP_HOST = "mcp.gustwork.internal";

export function mcpServerUrl(name: string): string {
  return `http://${MCP_HOST}/${encodeURIComponent(name)}`;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export type McpDecision = "allow" | "approve" | "block";

export interface McpCall {
  server: string;
  tool: string;
  args: unknown;
  decision: "allowed" | "blocked" | "approval_required";
  reason?: string;
  /** The call was allowed because a person approved it (that approval is now used). */
  approved?: boolean;
}

/** What one run's current agent step may do. Same decisions as `decideTool` in @gustwork/core. */
export interface McpUpstream {
  url: string;
  headers?: Record<string, string>;
  /** Serves this server in process instead of over the network (tools Gustwork runs itself). */
  fetch?: typeof fetch;
  /**
   * Offer the upstream's tools under other names: our name → its name. Only the
   * renamed tools are listed and callable, and every decision uses our names.
   */
  rename?: Record<string, string>;
}

export interface McpGrant {
  servers: Record<string, McpUpstream>;
  decide(server: string, tool: string, annotations: McpToolAnnotations): { decision: McpDecision; reason?: string };
  /** For `approve` tools: whether a person approved this exact call. Consumes the approval. */
  approved(server: string, tool: string, args: unknown): boolean;
  onCall(c: McpCall): void;
}

// Request headers worth passing upstream; the sandbox's own credentials never are.
const FORWARD = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id", "user-agent"];
const RETURN = ["content-type", "mcp-session-id", "mcp-protocol-version", "cache-control"];
const MAX_BODY = 4 << 20;

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

/**
 * MCP Streamable HTTP gateway. Per run (lease token) it serves only the
 * servers the current step selected, removes hidden and blocked tools from
 * `tools/list`, and checks every `tools/call` against the step's policy
 * before it goes upstream. The agent CLI's own config is only a convenience:
 * this is where the policy holds.
 */
export class McpGateway {
  private grants = new Map<string, { grant: McpGrant; annotations: Map<string, Map<string, McpToolAnnotations>> }>();

  constructor(private opts: { fetch?: typeof fetch } = {}) {}

  /**
   * Grants the holder of lease `token` the servers in `grant`, replacing any earlier grant. Returns a
   * function that revokes it. Its functions are called for requests of the sandbox, but in the context
   * the grant was made in: Gustwork's own tools read the run's organization's data (gustwork#455).
   */
  grant(token: string, grant: McpGrant): () => void {
    const servers = Object.fromEntries(Object.entries(grant.servers).map(([name, s]) => [name, s.fetch ? { ...s, fetch: AsyncResource.bind(s.fetch) } : s]));
    const own: McpGrant = { ...grant, servers, decide: AsyncResource.bind(grant.decide), approved: AsyncResource.bind(grant.approved), onCall: AsyncResource.bind(grant.onCall) };
    const entry = { grant: own, annotations: new Map() };
    this.grants.set(token, entry);
    return () => void (this.grants.get(token) === entry && this.grants.delete(token));
  }

  /** Plug into `new EgressProxy({ local: { [MCP_HOST]: gateway.handler } })`. */
  readonly handler: LocalHandler = (req, res, { token, url }) => {
    this.handle(req, res, token, url).catch((err: unknown) => {
      if (res.headersSent) res.destroy();
      else deny(res, 502, `tool gateway: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  private async handle(req: IncomingMessage, res: ServerResponse, token: string, url: URL) {
    const entry = this.grants.get(token);
    if (!entry) return deny(res, 403, "this step has no tools");
    const server = decodeURIComponent(url.pathname.replace(/^\/+|\/+$/g, ""));
    const upstream = Object.hasOwn(entry.grant.servers, server) ? entry.grant.servers[server] : undefined;
    if (!upstream) {
      entry.grant.onCall({ server, tool: "*", args: null, decision: "blocked", reason: "its server is not in this blueprint step's tools" });
      return deny(res, 404, `tool server "${server}" is not available to this step`);
    }
    if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) return deny(res, 405, "use GET, POST or DELETE");

    const headers = { ...pick(req.headers), ...upstream.headers };
    if (req.method !== "POST") return this.forward(res, upstream, req.method!, headers);

    const raw = await readBody(req);
    if (raw === undefined) return deny(res, 413, "request too large");
    let body: Message | Message[];
    try {
      body = JSON.parse(raw) as Message | Message[];
    } catch {
      return deny(res, 400, "not JSON");
    }
    if (Array.isArray(body)) {
      // Batches were dropped from MCP in 2025-06-18; refusing tool methods in them keeps the policy simple.
      if (body.some((m) => m.method?.startsWith("tools/"))) return deny(res, 400, "send tool requests one at a time");
      return this.forward(res, upstream, "POST", headers, raw);
    }

    if (body.method === "tools/call") {
      const tool = String(body.params?.name ?? "");
      // A renamed server answers to our names only; the call goes upstream under its own.
      const upstreamTool = upstream.rename ? (Object.hasOwn(upstream.rename, tool) ? upstream.rename[tool] : undefined) : tool;
      if (upstreamTool === undefined) {
        entry.grant.onCall({ server, tool, args: body.params?.arguments ?? {}, decision: "blocked", reason: "this server does not offer it" });
        return refuse(res, body.id, `Gustwork blocked this call: ${server} has no tool named ${tool}.`);
      }
      const args = body.params?.arguments ?? {};
      const { decision, reason } = entry.grant.decide(server, tool, await this.annotationsOf(entry, server, tool, upstream, headers));
      if (decision === "block") {
        entry.grant.onCall({ server, tool, args, decision: "blocked", reason });
        return refuse(res, body.id, `Gustwork blocked this call: ${reason ?? "the blueprint does not allow it"}. Do not try to get around this.`);
      }
      const approved = decision === "approve" && entry.grant.approved(server, tool, args);
      if (decision === "approve" && !approved) {
        entry.grant.onCall({ server, tool, args, decision: "approval_required" });
        return refuse(
          res,
          body.id,
          "This call needs a person's approval and was not made. Gustwork will ask once you finish: do the rest of the task without it, and say in your answer what the call was for.",
        );
      }
      entry.grant.onCall({ server, tool, args, decision: "allowed", ...(approved ? { approved: true } : {}) });
      const sent = upstreamTool === tool ? raw : JSON.stringify({ ...body, params: { ...body.params, name: upstreamTool } });
      return this.forward(res, upstream, "POST", headers, sent);
    }

    if (body.method === "tools/list") {
      const r = await this.fetchUpstream(upstream, "POST", headers, raw);
      const text = await r.text();
      const rewritten = rewriteMessages(text, r.headers.get("content-type") ?? "", (m) => {
        const tools = m.result?.tools;
        if (!Array.isArray(tools)) return m;
        const known = entry.annotations.get(server) ?? new Map<string, McpToolAnnotations>();
        entry.annotations.set(server, known);
        const visible = renamed(tools, upstream.rename).filter((t: { name?: unknown; annotations?: McpToolAnnotations }) => {
          const name = String(t.name ?? "");
          known.set(name, t.annotations ?? {});
          return entry.grant.decide(server, name, t.annotations ?? {}).decision !== "block";
        });
        return { ...m, result: { ...m.result, tools: visible } };
      });
      res.writeHead(r.status, returned(r.headers));
      return void res.end(rewritten);
    }

    return this.forward(res, upstream, "POST", headers, raw);
  }

  /**
   * Tool annotations decide the default policy, so a call to a tool the
   * gateway has not seen listed looks them up first. A tool the server does
   * not list (or a failed lookup) counts as destructive: fail closed.
   */
  private async annotationsOf(
    entry: { annotations: Map<string, Map<string, McpToolAnnotations>> },
    server: string,
    tool: string,
    upstream: McpUpstream,
    headers: Record<string, string>,
  ): Promise<McpToolAnnotations> {
    const cached = entry.annotations.get(server)?.get(tool);
    if (cached) return cached;
    const known = new Map<string, McpToolAnnotations>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const req = { jsonrpc: "2.0", id: `gustwork-tools-${page}`, method: "tools/list", params: cursor ? { cursor } : {} };
      const r = await this.fetchUpstream(upstream, "POST", { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, JSON.stringify(req));
      if (!r.ok) return { destructiveHint: true };
      let next: string | undefined;
      rewriteMessages(await r.text(), r.headers.get("content-type") ?? "", (m) => {
        for (const t of renamed((m.result?.tools as { name?: string; annotations?: McpToolAnnotations }[] | undefined) ?? [], upstream.rename)) known.set(String(t.name), t.annotations ?? {});
        next = typeof m.result?.nextCursor === "string" ? m.result.nextCursor : undefined;
        return m;
      });
      if (!next) break;
      cursor = next;
    }
    entry.annotations.set(server, known);
    return known.get(tool) ?? { destructiveHint: true };
  }

  private fetchUpstream(upstream: McpUpstream, method: string, headers: Record<string, string>, body?: string) {
    return (upstream.fetch ?? this.opts.fetch ?? fetch)(upstream.url, { method, headers, body });
  }

  private async forward(res: ServerResponse, upstream: McpUpstream, method: string, headers: Record<string, string>, body?: string) {
    const r = await this.fetchUpstream(upstream, method, headers, body);
    res.writeHead(r.status, returned(r.headers));
    if (!r.body) return void res.end();
    const stream = Readable.fromWeb(r.body as unknown as WebReadableStream<Uint8Array>);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }
}

/** An upstream's tool list under our names: renamed tools only, when the server is renamed. */
function renamed<T extends { name?: unknown }>(tools: T[], rename: Record<string, string> | undefined): T[] {
  if (!rename) return tools;
  const ours = new Map(Object.entries(rename).map(([mine, theirs]) => [theirs, mine]));
  return tools.flatMap((t) => {
    const name = ours.get(String(t.name ?? ""));
    return name === undefined ? [] : [{ ...t, name }];
  });
}

/** Applies `fn` to each JSON-RPC message in a JSON or server-sent-events body. */
export function rewriteMessages(text: string, contentType: string, fn: (m: Message) => Message): string {
  if (/text\/event-stream/i.test(contentType)) {
    return text
      .split(/\r?\n\r?\n/)
      .map((event) => {
        const lines = event.split(/\r?\n/);
        const data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
        if (!data.length) return event;
        let msg: Message;
        try {
          msg = JSON.parse(data.join("\n")) as Message;
        } catch {
          return event;
        }
        const rest = lines.filter((l) => !l.startsWith("data:"));
        return [...rest, `data: ${JSON.stringify(fn(msg))}`].join("\n");
      })
      .join("\n\n");
  }
  try {
    const parsed = JSON.parse(text) as Message | Message[];
    return JSON.stringify(Array.isArray(parsed) ? parsed.map(fn) : fn(parsed));
  } catch {
    return text;
  }
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function pick(h: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of FORWARD) {
    const v = h[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function returned(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of RETURN) {
    const v = h.get(k);
    if (v) out[k] = v;
  }
  return out;
}

/** A tool result with `isError`, so the agent reads why instead of seeing a transport failure. */
function refuse(res: ServerResponse, id: Message["id"], text: string) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError: true } });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function deny(res: ServerResponse, code: number, message: string) {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(message) + 1, connection: "close" });
  res.end(`${message}\n`);
}
