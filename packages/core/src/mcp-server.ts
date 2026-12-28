import type { McpToolDefinition } from "./code-search";

/**
 * A minimal MCP server (Streamable HTTP, JSON responses only) for tools Gustwork
 * serves itself, such as code search. It is shaped like `fetch`, so the tool
 * gateway can call it in process exactly as it calls a registered server over
 * the network: the same tool rules, logging and approvals apply.
 */
export interface InProcessMcpServer {
  name: string;
  version?: string;
  tools: McpToolDefinition[];
  call(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

export function mcpFetch(server: InProcessMcpServer): typeof fetch {
  const handle = async (m: Message): Promise<Record<string, unknown> | undefined> => {
    // Notifications (no id) get no answer.
    if (m.id === undefined || m.id === null) return undefined;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize": {
        const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "";
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.name, version: server.version ?? "1" },
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: server.tools });
      case "tools/call": {
        const name = String(m.params?.name ?? "");
        if (!server.tools.some((t) => t.name === name)) return err(-32602, `unknown tool ${name}`);
        const raw = m.params?.arguments;
        const args = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        try {
          const r = await server.call(name, args);
          return ok({ content: [{ type: "text", text: r.text }], isError: r.isError === true });
        } catch (e) {
          return ok({ content: [{ type: "text", text: `${server.name} failed: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
        }
      }
      default:
        return err(-32601, `method not found: ${m.method ?? "(none)"}`);
    }
  };

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  return (async (_input: unknown, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "DELETE") return new Response(null, { status: 200 });
    // No server-initiated messages, so no event stream to open.
    if (method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
    let body: Message | Message[];
    try {
      body = JSON.parse(typeof init?.body === "string" ? init.body : "") as Message | Message[];
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(handle))).filter((r) => r !== undefined);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await handle(body);
    return out ? json(out) : new Response(null, { status: 202 });
  }) as typeof fetch;
}
