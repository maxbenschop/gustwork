import type { ExecResult, Harness, McpServerAccess, ModelAccess, Sandbox } from "@gustwork/core";
import { claudeCodeParser, codexParser } from "./parse";

export { claudeCodeParser, codexParser, JsonLines } from "./parse";

/**
 * Harness adapters run an existing coding agent headlessly inside the sandbox.
 * Gustwork deliberately does not ship its own agent loop: these CLIs are
 * better and improve every month. CLI flags change between versions, so the
 * sandbox image pins them (docker/sandbox/Dockerfile). `pnpm gustwork check agents`
 * runs the real CLIs through these adapters: use it when a version goes up and
 * after a change here (docs/releases.md, "Agent CLIs").
 */

const PROMPT_PATH = "/tmp/gustwork/prompt.md";
const MCP_CONFIG_PATH = "/tmp/gustwork/mcp.json";

/** Claude Code's `--mcp-config` format; also handed to custom harnesses as $GUSTWORK_MCP_CONFIG. */
export function mcpConfigJson(servers: McpServerAccess[]): string {
  return JSON.stringify({ mcpServers: Object.fromEntries(servers.map((s) => [s.name, { type: "http", url: s.url }])) }, null, 2);
}

/** Codex `-c` overrides that add each server (and only these come from Gustwork). */
export function codexMcpArgs(servers: McpServerAccess[]): string {
  return servers.map((s) => ` -c ${shq(`mcp_servers.${s.name}.url=${JSON.stringify(s.url)}`)}`).join("");
}

/**
 * Codex `-c` overrides that make the run's model endpoint its provider (gustwork#367). Codex takes no
 * address from the environment: without these it calls OpenAI's own. The key stays off the command
 * line: `env_key` names the variable Codex reads it from. WebSockets are off for a provider that
 * doesn't ask for them, and the model gateway has none.
 * https://learn.chatgpt.com/docs/config-file/config-reference
 */
export function codexProviderArgs(baseUrl: string): string {
  const provider = `{name="Gustwork",base_url=${JSON.stringify(baseUrl)},env_key="OPENAI_API_KEY",wire_api="responses"}`;
  return ` -c ${shq('model_provider="gustwork"')} -c ${shq(`model_providers.gustwork=${provider}`)}`;
}

/**
 * Codex's web search runs at its provider, past the sandbox's allowed hosts. "cached" keeps it to the
 * pages OpenAI has already; by itself Codex picks "live" when it runs without its own sandbox, as
 * here, and then the provider opens any page it asks for (gustwork#407). The gateway sees to it too.
 * https://learn.chatgpt.com/docs/config-file/config-reference
 */
const codexSearchArg = (model: ModelAccess) => (model.openNetwork ? "" : ` -c ${shq('web_search="cached"')}`);

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Writes the MCP config when the step has tools. Returns whether it did. */
async function withMcp(sb: Sandbox, servers: McpServerAccess[] | undefined): Promise<boolean> {
  if (!servers?.length) return false;
  await sb.writeFile(MCP_CONFIG_PATH, mcpConfigJson(servers));
  return true;
}

async function withPrompt(sb: Sandbox, prompt: string, run: () => Promise<ExecResult>): Promise<ExecResult> {
  await sb.writeFile(PROMPT_PATH, prompt);
  return run();
}

/** Anthropic's Claude Code CLI. Needs a model reachable over the Anthropic API (directly or via a gateway like LiteLLM). */
export const claudeCode: Harness = {
  name: "claude-code",
  async run(sb, { prompt, model, cwd, timeoutMs, onActivity, mcpServers, env, signal }) {
    requireProtocol(model, "anthropic", this.name);
    const parser = claudeCodeParser((a) => onActivity?.(a));
    // --strict-mcp-config: ignore every other MCP config (user, project, .mcp.json in the repo).
    const mcp = (await withMcp(sb, mcpServers)) ? `--mcp-config ${MCP_CONFIG_PATH} --strict-mcp-config` : "--strict-mcp-config";
    const r = await withPrompt(sb, prompt, () =>
      sb.exec(`claude -p --dangerously-skip-permissions ${mcp} --output-format stream-json --verbose --model "$GUSTWORK_MODEL" < ${PROMPT_PATH}`, {
        cwd,
        timeoutMs,
        signal,
        env: {
          ...env,
          ANTHROPIC_BASE_URL: model.baseUrl,
          ANTHROPIC_API_KEY: model.apiKey,
          GUSTWORK_MODEL: model.model,
          // The run's key is valid for one model: keep Claude Code's background and subagent calls on it too.
          ANTHROPIC_SMALL_FAST_MODEL: model.model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model.model,
          ANTHROPIC_DEFAULT_SONNET_MODEL: model.model,
          ANTHROPIC_DEFAULT_OPUS_MODEL: model.model,
          CLAUDE_CODE_SUBAGENT_MODEL: model.model,
          // Nonessential traffic (telemetry, update checks) would only be blocked by the egress proxy.
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          // Bedrock and Vertex AI refuse beta flags they don't know.
          ...(model.platform ? { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1" } : {}),
        },
        onStdout: (c) => parser.push(c),
      }),
    );
    const { text, isError } = parser.result();
    return { exitCode: isError && r.exitCode === 0 ? 1 : r.exitCode, stdout: text, stderr: isError ? text || r.stderr : r.stderr };
  },
};

/** OpenAI's Codex CLI. Works with any endpoint that has OpenAI's Responses API (OpenAI, vLLM, Ollama, LM Studio, LiteLLM). */
export const codex: Harness = {
  name: "codex",
  async run(sb, { prompt, model, cwd, timeoutMs, onActivity, mcpServers, env, signal }) {
    requireProtocol(model, "openai", this.name);
    const parser = codexParser((a) => onActivity?.(a));
    const started = Date.now();
    const r = await withPrompt(sb, prompt, () =>
      // `-` is a prompt on stdin. As an argument it can't be longer than 128 KiB on Linux, and a plan can (gustwork#448).
      sb.exec(`codex exec --json --dangerously-bypass-approvals-and-sandbox${codexProviderArgs(model.baseUrl)}${codexSearchArg(model)}${codexMcpArgs(mcpServers ?? [])} -m "$GUSTWORK_MODEL" - < ${PROMPT_PATH}`, {
        cwd,
        timeoutMs,
        signal,
        env: { ...env, OPENAI_API_KEY: model.apiKey, GUSTWORK_MODEL: model.model },
        onStdout: (c) => parser.push(c),
      }),
    );
    const { text, isError, reason } = parser.result();
    const exitCode = isError && r.exitCode === 0 ? 1 : r.exitCode;
    const said = r.stderr.trim();
    if (exitCode === 0) return { exitCode, stdout: text || r.stdout, stderr: said };
    // A sandbox only says that it stopped a command when that printed nothing itself.
    const late = timeoutMs !== undefined && Date.now() - started >= timeoutMs ? `timed out after ${timeoutMs} ms` : "";
    return { exitCode, stdout: text || r.stdout, stderr: [...new Set([late, reason || said])].filter(Boolean).join("\n") };
  },
};

/**
 * Bring your own agent: a shell command template. The prompt is at $GUSTWORK_PROMPT_FILE and
 * model details are in $GUSTWORK_MODEL, $GUSTWORK_BASE_URL, $GUSTWORK_API_KEY, $GUSTWORK_PROTOCOL.
 * When the step has tools, $GUSTWORK_MCP_CONFIG points at a Claude Code-style `mcpServers` JSON file.
 * Example: 'opencode run "$(cat $GUSTWORK_PROMPT_FILE)"'
 */
export function customHarness(name: string, command: string): Harness {
  return {
    name,
    async run(sb, { prompt, model, cwd, timeoutMs, mcpServers, env, signal }) {
      const mcp = await withMcp(sb, mcpServers);
      return withPrompt(sb, prompt, () =>
        sb.exec(command, {
          cwd,
          timeoutMs,
          signal,
          env: {
            ...env,
            ...(mcp ? { GUSTWORK_MCP_CONFIG: MCP_CONFIG_PATH } : {}),
            GUSTWORK_PROMPT_FILE: PROMPT_PATH,
            GUSTWORK_MODEL: model.model,
            GUSTWORK_BASE_URL: model.baseUrl,
            GUSTWORK_API_KEY: model.apiKey,
            GUSTWORK_PROTOCOL: model.protocol,
          },
        }),
      );
    },
  };
}

export const HARNESSES = { "claude-code": claudeCode, codex } as const;
export type HarnessName = keyof typeof HARNESSES;

/** Picks a sensible default harness for a provider protocol. */
export function harnessFor(name: string | undefined, model: ModelAccess): Harness {
  if (name && name in HARNESSES) return HARNESSES[name as HarnessName];
  if (name?.startsWith("custom:")) return customHarness(name, name.slice("custom:".length));
  return model.protocol === "anthropic" ? claudeCode : codex;
}

function requireProtocol(model: ModelAccess, want: ModelAccess["protocol"], harness: string) {
  if (model.protocol !== want) {
    throw new Error(`${harness} needs a provider that speaks the ${want} API; "${model.model}" uses ${model.protocol}. Put a gateway such as LiteLLM in front, or pick another harness.`);
  }
}
