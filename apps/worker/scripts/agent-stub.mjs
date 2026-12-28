/**
 * What check-agents.ts runs inside the sandbox: a stand-in for the model gateway and for an MCP server, in plain Node.
 *
 *   node agent-stub.mjs <port> <log file>
 *
 * The model asks for one call of the MCP tool `lookup` and answers once it has that tool's result. When
 * the agent keeps its MCP tools behind a search, as Claude Code does, it searches for the tool first.
 * A key ending in "refused" is turned down instead. Any other path is a 404, as at the real gateway.
 * Every request is a line of JSON in the log file, which exists as soon as the server listens.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const [port, log] = process.argv.slice(2);
const FOUND = "lookup-result-7431";

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const path = req.url.split("?")[0];
  const body = raw.startsWith("{") ? JSON.parse(raw) : {};
  const key = req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "");
  const sent = path.startsWith("/model/") ? { beta: req.headers["anthropic-beta"], body } : { rpc: body.method };
  appendFileSync(log, `${JSON.stringify({ method: req.method, path, key, ...sent })}\n`);

  const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const events = (list) => res.writeHead(200, { "content-type": "text/event-stream" }).end(list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));

  if (path === "/mcp") {
    if (req.method !== "POST") return res.writeHead(405).end();
    if (body.id === undefined) return res.writeHead(202).end(); // A notification.
    const results = {
      initialize: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "check", version: "1" } },
      "tools/list": { tools: [{ name: "lookup", description: "Looks up the answer.", inputSchema: { type: "object", properties: {} } }] },
      "tools/call": { content: [{ type: "text", text: FOUND }] },
    };
    return json(200, { jsonrpc: "2.0", id: body.id, result: results[body.method] ?? {} });
  }

  const messages = path === "/model/v1/messages";
  if (req.method !== "POST" || !(messages || path === "/model/responses")) return json(404, { error: { message: `Gustwork: ${req.method} ${path} is not available` } });
  if (key?.endsWith("refused")) return json(400, { type: "error", error: { type: "invalid_request_error", message: "This key is refused on purpose." } });

  // Codex lists an MCP server's tools under a namespace, Claude Code by their full name.
  const tools = (body.tools ?? []).flatMap((t) => (t.type === "namespace" ? t.tools.map((inner) => ({ name: inner.name, namespace: t.name })) : [{ name: t.name }]));
  const found = raw.includes(FOUND);
  // Each call once: an agent that may not use the tool gets an answer then, and doesn't go round in circles.
  const call = [
    { id: "call_lookup", tool: tools.find((t) => t.name?.endsWith("lookup")), input: {} },
    { id: "call_search", tool: tools.find((t) => t.name === "ToolSearch"), input: { query: "select:mcp__check__lookup", max_results: 1 } },
  ].find((c) => !found && c.tool && !raw.includes(c.id));
  const text = found ? `The tool said ${FOUND}.` : "The tool gave no result.";

  if (messages) {
    const block = call ? { type: "tool_use", id: call.id, name: call.tool.name, input: {} } : { type: "text", text: "" };
    const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text };
    return events([
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]);
  }
  const item = call
    ? { type: "function_call", id: "fc_1", call_id: call.id, ...call.tool, arguments: JSON.stringify(call.input), status: "completed" }
    : { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 };
  return events([
    { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage } },
  ]);
}).listen(Number(port), "127.0.0.1", () => writeFileSync(log, "", { flag: "a" }));
