import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { blobUrl, codeSearchConfig, extractSymbols, indexablePath, languageOf, looksBinary, normalizeLanguage } from "../src/code-search";
import { blueprintToolServers, loadBlueprints } from "../src/blueprint";
import { mcpFetch } from "../src/mcp-server";

describe("what gets indexed", () => {
  it("skips dependencies, build output, lockfiles, minified and binary files", () => {
    expect(indexablePath("src/payouts/intent.ts")).toBe(true);
    expect(indexablePath("Dockerfile")).toBe(true);
    for (const p of ["node_modules/x/index.js", "web/dist/app.js", "vendor/github.com/x/y.go", "pnpm-lock.yaml", "app.min.js", "logo.png", "a/b/.git/config", "x.js.map"]) {
      expect(indexablePath(p), p).toBe(false);
    }
    expect(looksBinary(new Uint8Array([104, 105, 0, 1]))).toBe(true);
    expect(looksBinary(new TextEncoder().encode("plain text"))).toBe(false);
  });

  it("names languages and accepts common spellings", () => {
    expect(languageOf("a/b.tsx")).toBe("typescript");
    expect(languageOf("Dockerfile")).toBe("dockerfile");
    expect(languageOf("LICENSE")).toBeNull();
    expect(["ts", "golang", "py", "C#"].map(normalizeLanguage)).toEqual(["typescript", "go", "python", "csharp"]);
  });
});

describe("extractSymbols", () => {
  it("finds top-level definitions in TypeScript, not locals", () => {
    const src = "export class PayoutIntent {}\nexport default async function create() {\n  const local = 1;\n}\nexport interface Money {}\ntype Id = string;\nexport const LIMIT = 3;\nexport enum State { A }\n";
    expect(extractSymbols("x.ts", src)).toEqual([
      { name: "PayoutIntent", kind: "class", line: 1 },
      { name: "create", kind: "function", line: 2 },
      { name: "Money", kind: "interface", line: 5 },
      { name: "Id", kind: "type", line: 6 },
      { name: "LIMIT", kind: "variable", line: 7 },
      { name: "State", kind: "enum", line: 8 },
    ]);
  });

  it("knows Python methods from functions, and Go methods, structs and interfaces", () => {
    expect(extractSymbols("a.py", "class Payout:\n    def settle(self):\n        pass\n\nasync def run():\n    pass\n")).toEqual([
      { name: "Payout", kind: "class", line: 1 },
      { name: "settle", kind: "method", line: 2 },
      { name: "run", kind: "function", line: 5 },
    ]);
    expect(extractSymbols("a.go", "type Ledger struct{}\ntype Store interface {\n}\nfunc (l *Ledger) Post() {}\nfunc New() *Ledger { return nil }\n")).toEqual([
      { name: "Ledger", kind: "class", line: 1 },
      { name: "Store", kind: "interface", line: 2 },
      { name: "Post", kind: "method", line: 4 },
      { name: "New", kind: "function", line: 5 },
    ]);
  });

  it("covers Rust, Java, Ruby and protobuf, and leaves unknown files alone", () => {
    expect(extractSymbols("a.rs", "pub struct Ledger;\npub(crate) async fn post() {}\ntrait Store {}\n").map((s) => `${s.kind}:${s.name}`)).toEqual(["class:Ledger", "function:post", "interface:Store"]);
    expect(extractSymbols("A.java", "public final class Payouts {\n  interface Hook {}\n}\n").map((s) => `${s.kind}:${s.name}`)).toEqual(["class:Payouts", "interface:Hook"]);
    expect(extractSymbols("a.rb", "module Billing\n  class Invoice\n    def self.due?\n").map((s) => `${s.kind}:${s.name}`)).toEqual(["module:Billing", "class:Invoice", "method:due?"]);
    expect(extractSymbols("a.proto", "service Payouts {}\nmessage PayoutIntent {}\n").map((s) => `${s.kind}:${s.name}`)).toEqual(["interface:Payouts", "type:PayoutIntent"]);
    expect(extractSymbols("notes.txt", "class Foo")).toEqual([]);
  });
});

describe("blobUrl", () => {
  it("links a file at a commit, with a line or a range", () => {
    expect(blobUrl("https://github.com/", "acme/pay", "abc", "src/a b.ts", { start: 3 })).toBe("https://github.com/acme/pay/blob/abc/src/a%20b.ts#L3");
    expect(blobUrl("https://github.com", "acme/pay", "abc", "x.ts", { start: 3, end: 9 })).toBe("https://github.com/acme/pay/blob/abc/x.ts#L3-L9");
  });
});

describe("codeSearchConfig", () => {
  it("defaults to the built-in index, also for anything it can't read", () => {
    expect(codeSearchConfig(null)).toEqual({ backend: "builtin" });
    expect(codeSearchConfig({ backend: "mcp", server: "Bad Name", tools: { code_search: "x" } })).toEqual({ backend: "builtin" });
    expect(codeSearchConfig({ backend: "mcp", server: "sourcegraph", tools: { code_search: "keyword_search", read_file: "read_file" } })).toEqual({
      backend: "mcp",
      server: "sourcegraph",
      tools: { code_search: "keyword_search", read_file: "read_file" },
    });
  });
});

describe("the built-in blueprints", () => {
  it("give research, plan and implement agents code_search", async () => {
    const bps = await loadBlueprints(resolve(import.meta.dirname, "../../../blueprints"));
    for (const name of ["research", "plan", "implement-plan", "implement-stack"]) expect(blueprintToolServers(bps.get(name)!), name).toEqual(["code_search"]);
    expect(blueprintToolServers(bps.get("review-pr")!)).toEqual([]);
  });
});

describe("mcpFetch", () => {
  const server = mcpFetch({
    name: "test",
    tools: [{ name: "echo", description: "", inputSchema: { type: "object" } }],
    async call(tool, args) {
      if (args.fail) throw new Error("boom");
      return { text: `${tool}:${JSON.stringify(args)}` };
    },
  });
  const post = async (body: unknown) => server("gustwork:test", { method: "POST", body: JSON.stringify(body) });

  it("speaks enough MCP for Claude Code and Codex: initialize, notifications, tools", async () => {
    const init = await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).json();
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test" } } });
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect(await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { a: 1 } } })).json()).toMatchObject({
      result: { content: [{ type: "text", text: 'echo:{"a":1}' }], isError: false },
    });
  });

  it("turns failures into tool errors and unknown methods into JSON-RPC errors", async () => {
    expect(await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { fail: true } } })).json()).toMatchObject({ result: { isError: true } });
    expect(await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } })).json()).toMatchObject({ error: { code: -32602 } });
    expect(await (await post({ jsonrpc: "2.0", id: 5, method: "resources/list" })).json()).toMatchObject({ error: { code: -32601 } });
    expect((await server("gustwork:test", { method: "GET" })).status).toBe(405);
  });
});
