import { describe, expect, it } from "vitest";
import type { AgentActivity } from "@gustwork/core";
import { claudeCodeParser, codexParser, JsonLines, MAX_LINE_CHARS } from "../src/parse";

it("parses Claude Code stream-json, including lines split across chunks", () => {
  const acts: AgentActivity[] = [];
  const p = claudeCodeParser((a) => acts.push(a));
  const lines = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "text", text: "**Researching payout processes**\nLooking for SEPA." }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "lib/payouts.rb" } }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Grep", input: { pattern: "SEPA" } }] } },
    { type: "result", subtype: "success", is_error: false, result: "Payouts use PayoutIntent." },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n";
  p.push(lines.slice(0, 50));
  p.push(lines.slice(50));
  expect(acts).toEqual([
    { kind: "text", text: "**Researching payout processes**\nLooking for SEPA." },
    { kind: "tool", tool: "Read", target: "lib/payouts.rb" },
    { kind: "tool", tool: "Grep", target: "SEPA" },
  ]);
  expect(p.result()).toEqual({ text: "Payouts use PayoutIntent.", isError: false });
});

it("parses Codex exec --json events and keeps the last agent message as the answer", () => {
  const acts: AgentActivity[] = [];
  const p = codexParser((a) => acts.push(a));
  p.push(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "rg SEPA" } }) + "\n");
  p.push(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }) + "\n");
  expect(acts).toEqual([
    { kind: "tool", tool: "Bash", target: "rg SEPA" },
    { kind: "text", text: "Done." },
  ]);
  expect(p.result().text).toBe("Done.");
});

/* What Codex 0.175.0 and 0.180.0 print, captured by running them against a server that answers like this. */
describe("why Codex gave up (gustwork#406)", () => {
  const parse = (...events: object[]) => {
    const acts: AgentActivity[] = [];
    const p = codexParser((a) => acts.push(a));
    for (const e of events) p.push(`${JSON.stringify(e)}\n`);
    return { acts, ...p.result() };
  };
  const failed = (message: string) => [{ type: "error", message }, { type: "turn.failed", error: { message } }];

  it.each([
    [
      "a wrong key, without the gateway's own address",
      "unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-****wxyz. You can find your API key at https://platform.openai.com/account/api-keys., url: http://10.0.0.2:3128/model/responses, request id: req_1",
      "unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-****wxyz. You can find your API key at https://platform.openai.com/account/api-keys., request id: req_1",
    ],
    ["no credit", "Quota exceeded. Check your plan and billing details.", "Quota exceeded. Check your plan and billing details."],
    ["a rate limit", "exceeded retry limit, last status: 429 Too Many Requests", "exceeded retry limit, last status: 429 Too Many Requests"],
    ["a missing model", "The model `gpt-9` does not exist or you do not have access to it.", "The model `gpt-9` does not exist or you do not have access to it."],
    [
      "a refused request, whose reason comes as JSON",
      `{"error":{"message":"Unsupported parameter: 'reasoning.summary' is not supported with this model.","type":"invalid_request_error","code":"unsupported_parameter"}}`,
      "Unsupported parameter: 'reasoning.summary' is not supported with this model.",
    ],
  ])("%s", (_, message, reason) => {
    expect(parse({ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, ...failed(message))).toEqual({ acts: [], text: "", isError: true, reason });
  });

  it("the latest problem, when Codex was stopped while it still tried", () => {
    const retry = (n: number) => ({ type: "error", message: `Reconnecting... ${n}/5 (unexpected status 502 Bad Gateway: no upstream, url: http://10.0.0.2:3128/model/responses)` });
    expect(parse(retry(1), retry(2))).toMatchObject({ isError: false, reason: "unexpected status 502 Bad Gateway: no upstream" });
    expect(parse({ type: "error", message: "Reconnecting... waiting for network (Connection failed: error sending request)" }).reason).toBe("Connection failed: error sending request");
  });

  it("nothing, when it got past the problem or only warned", () => {
    const done = [{ type: "item.completed", item: { type: "agent_message", text: "Done." } }, { type: "turn.completed", usage: {} }];
    expect(parse({ type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion)" }, ...done)).toMatchObject({ text: "Done.", isError: false, reason: "" });
    const warning = { type: "item.completed", item: { type: "error", message: "Model metadata for `m` not found. Defaulting to fallback metadata.", severity: "warning" } };
    expect(parse(warning, ...done)).toMatchObject({ isError: false, reason: "" });
  });
});

it("leaves out a line that never seems to end, and reads the ones around it", () => {
  const seen: unknown[] = [];
  const lines = new JsonLines((o) => seen.push(o));
  const held = () => (lines as unknown as { buf: string }).buf.length;
  lines.push('{"n":1}\n{"n":');
  const piece = "x".repeat(1024 * 1024);
  let most = 0;
  for (let i = 0; i < 40; i++) {
    lines.push(piece);
    most = Math.max(most, held());
  }
  expect(most).toBeLessThanOrEqual(MAX_LINE_CHARS);
  lines.push('2}\n{"n":3}\n\nnot json\n{"n"');
  lines.push(":4}\n");
  expect(seen).toEqual([{ n: 1 }, { n: 3 }, { n: 4 }]);
});
