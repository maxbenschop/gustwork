import type { ModelAccess, Sandbox } from "@gustwork/core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeCode, codex, codexMcpArgs, customHarness, mcpConfigJson } from "../src/index";

const servers = [{ name: "sourcegraph", url: "http://mcp.gustwork.internal/sourcegraph" }];

function sandbox(agent: { events?: object[]; exitCode?: number; stderr?: string; takesMs?: number } = {}) {
  const files: Record<string, string> = {};
  const execs: { cmd: string; env?: Record<string, string> }[] = [];
  const sb: Sandbox = {
    id: "sb",
    async exec(cmd, opts) {
      execs.push({ cmd, env: opts?.env });
      const stdout = (agent.events ?? []).map((e) => `${JSON.stringify(e)}\n`).join("");
      if (agent.takesMs) await new Promise((r) => setTimeout(r, agent.takesMs));
      opts?.onStdout?.(stdout);
      return { exitCode: agent.exitCode ?? 0, stdout, stderr: agent.stderr ?? "" };
    },
    async readFile(p) {
      return files[p] ?? "";
    },
    async writeFile(p, c) {
      files[p] = c;
    },
    async destroy() {},
  };
  return { sb, files, execs };
}

const anthropic: ModelAccess = { model: "m", protocol: "anthropic", baseUrl: "http://llm", apiKey: "k" };
const openai: ModelAccess = { ...anthropic, protocol: "openai" };

describe("Codex's model provider", () => {
  const started = async (model: ModelAccess, mcpServers?: typeof servers) => {
    const s = sandbox();
    await codex.run(s.sb, { prompt: "p", model, cwd: "/w", mcpServers });
    return s.execs[0]!;
  };

  /** What the shell in the sandbox hands to Codex: the command runs for real, with a stand-in that prints its arguments, then its input. */
  const handed = (cmd: string, prompt = "p") => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-codex-"));
    try {
      writeFileSync(join(dir, "codex"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done\ncat\n`, { mode: 0o755 });
      writeFileSync(join(dir, "prompt.md"), prompt);
      const out = execFileSync("sh", ["-c", cmd.replace("/tmp/gustwork/prompt.md", "prompt.md")], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: `${dir}:${process.env.PATH}`, GUSTWORK_MODEL: "m" } });
      const parts = out.split("\0");
      return { args: parts.slice(0, -1), input: parts.at(-1) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const argsOf = (cmd: string) => handed(cmd).args;

  it("is the run's own model endpoint, with and without tools (gustwork#367)", async () => {
    // Codex takes no address from the environment: OPENAI_BASE_URL is ignored.
    for (const tools of [undefined, servers]) {
      const { cmd, env } = await started({ ...openai, baseUrl: "http://10.0.0.2:3128/model", apiKey: "hly_secret" }, tools);
      const args = argsOf(cmd);
      expect(args).toContain('model_provider="gustwork"');
      expect(args).toContain('model_providers.gustwork={name="Gustwork",base_url="http://10.0.0.2:3128/model",env_key="OPENAI_API_KEY",wire_api="responses"}');
      expect(env).toMatchObject({ OPENAI_API_KEY: "hly_secret", GUSTWORK_MODEL: "m" });
      // Anything in the sandbox can read a command line, and it ends up in process lists.
      expect(cmd).not.toContain("hly_secret");
    }
  });

  it("keeps an address with quotes and shell syntax in one argument", async () => {
    const baseUrl = `http://llm/v1?a='b'&c="d"&e=$(touch pwned)\`id\`\\`;
    const args = argsOf((await started({ ...openai, baseUrl })).cmd);
    const provider = args.find((a) => a.startsWith("model_providers."))!;
    // A TOML basic string escapes these characters the way JSON does.
    expect(JSON.parse(/base_url=("(?:[^"\\]|\\.)*")/.exec(provider)![1]!)).toBe(baseUrl);
    expect(args.filter((a) => a === "-c")).toHaveLength(3);
  });

  it("searches only the pages its provider has already, unless the sandbox may reach everything itself (gustwork#407)", async () => {
    // Without its own sandbox, as here, Codex chooses "live": then the provider opens any page it asks for.
    expect(argsOf((await started(openai)).cmd)).toContain('web_search="cached"');
    expect((await started({ ...openai, openNetwork: true })).cmd).not.toContain("web_search");
  });

  it("gets its prompt on stdin, where a long plan fits (gustwork#448)", async () => {
    // Linux takes 128 KiB at most in one argument.
    const prompt = `Build "this" for $5.\n${"é".repeat(200_000)}`;
    const { args, input } = handed((await started(openai)).cmd, prompt);
    expect(args.at(-1)).toBe("-");
    expect(input === prompt).toBe(true);
  });
});

describe("a Codex run that fails", () => {
  const failing = (agent: Parameters<typeof sandbox>[0], timeoutMs?: number) => codex.run(sandbox(agent).sb, { prompt: "p", model: openai, cwd: "/w", timeoutMs });

  it("says why (gustwork#406)", async () => {
    const reason = "The model `gpt-9` does not exist or you do not have access to it.";
    const events = [{ type: "error", message: reason }, { type: "turn.failed", error: { message: reason } }];
    expect(await failing({ events, exitCode: 1 })).toMatchObject({ exitCode: 1, stderr: reason });
    // A turn that failed is a failed run, whatever Codex exits with.
    expect(await failing({ events, exitCode: 0 })).toMatchObject({ exitCode: 1, stderr: reason });
  });

  it("keeps what else is on stderr when there is no event to go by", async () => {
    expect((await failing({ exitCode: 1, stderr: "Error loading config.toml: unknown variant\n" })).stderr).toBe("Error loading config.toml: unknown variant");
  });

  it("says so when the time limit stopped it", async () => {
    const events = [{ type: "error", message: "Reconnecting... waiting for network (Connection failed: error sending request)" }];
    expect((await failing({ exitCode: 143, takesMs: 30 }, 20)).stderr).toBe("timed out after 20 ms");
    expect((await failing({ events, exitCode: 143, takesMs: 30 }, 20)).stderr).toBe("timed out after 20 ms\nConnection failed: error sending request");
  });

  it("leaves a run that worked alone", async () => {
    const events = [{ type: "error", message: "Reconnecting... 1/5 (x)" }, { type: "item.completed", item: { type: "agent_message", text: "Done." } }, { type: "turn.completed" }];
    expect(await failing({ events })).toEqual({ exitCode: 0, stdout: "Done.", stderr: "" });
  });
});

describe("cloud platforms", () => {
  it("Claude Code keeps its experimental betas off behind Bedrock and Vertex AI, and only there", async () => {
    const direct = sandbox();
    await claudeCode.run(direct.sb, { prompt: "p", model: anthropic, cwd: "/w" });
    expect(direct.execs.at(-1)!.env).not.toHaveProperty("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS");
    const cloud = sandbox();
    await claudeCode.run(cloud.sb, { prompt: "p", model: { ...anthropic, platform: "bedrock" }, cwd: "/w" });
    expect(cloud.execs.at(-1)!.env).toMatchObject({ CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", ANTHROPIC_BASE_URL: "http://llm" });
  });
});

describe("MCP config", () => {
  it("Claude Code loads only Gustwork's servers", async () => {
    const s = sandbox();
    await claudeCode.run(s.sb, { prompt: "p", model: anthropic, cwd: "/w", mcpServers: servers, env: { HTTP_PROXY: "http://proxy" } });
    expect(s.execs[0]!.cmd).toContain("--mcp-config /tmp/gustwork/mcp.json --strict-mcp-config");
    expect(JSON.parse(s.files["/tmp/gustwork/mcp.json"]!)).toEqual({ mcpServers: { sourcegraph: { type: "http", url: servers[0]!.url } } });
    expect(s.execs[0]!.env).toMatchObject({ HTTP_PROXY: "http://proxy", ANTHROPIC_API_KEY: "k" });
  });

  it("Claude Code without tools ignores every MCP config, including the repo's", async () => {
    const s = sandbox();
    await claudeCode.run(s.sb, { prompt: "p", model: anthropic, cwd: "/w" });
    expect(s.execs[0]!.cmd).toContain("--strict-mcp-config");
    expect(s.execs[0]!.cmd).not.toContain("--mcp-config ");
    expect(s.files["/tmp/gustwork/mcp.json"]).toBeUndefined();
  });

  it("Codex gets each server as a config override", async () => {
    expect(codexMcpArgs(servers)).toBe(` -c 'mcp_servers.sourcegraph.url="http://mcp.gustwork.internal/sourcegraph"'`);
    const s = sandbox();
    await codex.run(s.sb, { prompt: "p", model: openai, cwd: "/w", mcpServers: servers });
    expect(s.execs[0]!.cmd).toContain("mcp_servers.sourcegraph.url");
  });

  it("custom harnesses find the config in $GUSTWORK_MCP_CONFIG", async () => {
    const s = sandbox();
    await customHarness("x", "run-agent").run(s.sb, { prompt: "p", model: openai, cwd: "/w", mcpServers: servers });
    expect(s.execs[0]!.env?.GUSTWORK_MCP_CONFIG).toBe("/tmp/gustwork/mcp.json");
    expect(s.files["/tmp/gustwork/mcp.json"]).toBe(mcpConfigJson(servers));
  });
});
