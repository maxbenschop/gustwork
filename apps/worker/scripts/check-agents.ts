/**
 * Checks that the agent CLIs in the sandbox image still work the way Gustwork runs them (packages/harness).
 * In a sandbox without a network, each CLI does a small task against a stand-in for the model gateway
 * (agent-stub.mjs): it has to call the address it was given with the run's key, send nothing the real
 * gateway refuses or leaves out, use an MCP tool without asking, hand back its answer, and say why when a
 * call is refused.
 *
 * Run it whenever a version in docker/sandbox/Dockerfile goes up, and on a sandbox image of your own
 * (docs/releases.md, "Agent CLIs"). It needs Docker and the image, but no install, database or model key.
 *
 *   gustwork check agents [--image <image>] [--claude-code <version>] [--codex <version>]
 *
 *   --image                   the sandbox image (default: GUSTWORK_SANDBOX_IMAGE, or gustwork-sandbox:local)
 *   --claude-code, --codex    try this version instead of the image's. npm installs it in the throwaway
 *                             container, whose network is cut before the check starts.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs, promisify } from "node:util";
import type { AgentActivity } from "@gustwork/core";
import { opensAddress, withinReach } from "@gustwork/gateway";
import { HARNESSES } from "@gustwork/harness";
import { DockerSandboxProvider } from "@gustwork/sandbox";

const { values: options } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== "--"),
  allowPositionals: true, // "check agents", when it runs as `gustwork check agents`
  options: { image: { type: "string" }, "claude-code": { type: "string" }, codex: { type: "string" } },
});
const image = options.image ?? process.env.GUSTWORK_SANDBOX_IMAGE ?? "gustwork-sandbox:local";

const AGENTS = {
  "claude-code": { package: "@anthropic-ai/claude-code", command: "claude", protocol: "anthropic", endpoint: "/model/v1/messages" },
  codex: { package: "@openai/codex", command: "codex", protocol: "openai", endpoint: "/model/responses" },
} as const;
const DIR = "/tmp/gustwork-check";
const LOG = `${DIR}/requests.jsonl`;
const PORT = 9999;
const KEY = "hly_check";
const docker = (...args: string[]) => promisify(execFile)("docker", args);

/** Runs one agent's checks in a container of its own. Returns the report and how many failed. */
async function checkAgent(name: keyof typeof AGENTS): Promise<{ report: string; failed: number }> {
  const agent = AGENTS[name];
  const install = options[name] && `${agent.package}@${options[name]}`;
  const lines: string[] = [];
  let failed = 0;
  const check = (label: string, pass: boolean, detail: string) => {
    if (!pass) failed++;
    lines.push(`${pass ? "ok  " : "FAIL"} ${label}${pass ? "" : `\n     ${detail.slice(0, 600)}`}`);
  };
  const sb = await new DockerSandboxProvider({ image, network: install ? "bridge" : "none" }).create();
  try {
    if (install) {
      // As root and with -g, like the Dockerfile: it replaces the image's own version.
      await docker("exec", "-u", "root", sb.id, "npm", "install", "-g", "--silent", install);
      await docker("network", "disconnect", "bridge", sb.id);
    }
    const version = await sb.exec(`${agent.command} --version`);
    lines.push(`${name}: ${(version.stdout || version.stderr).trim()}`);

    await sb.writeFile(`${DIR}/stub.mjs`, readFileSync(new URL("./agent-stub.mjs", import.meta.url), "utf8"));
    const up = await sb.exec(`node ${DIR}/stub.mjs ${PORT} ${LOG} > ${DIR}/stub.out 2>&1 & for i in $(seq 100); do [ -e ${LOG} ] && exit 0; sleep 0.1; done; cat ${DIR}/stub.out; exit 1`);
    if (up.exitCode !== 0) throw new Error(`the stand-in model did not start: ${up.stdout}${up.stderr}`);

    const activity: AgentActivity[] = [];
    const run = (apiKey: string) =>
      HARNESSES[name].run(sb, {
        prompt: "Look up the answer.",
        model: { model: "check-model", protocol: agent.protocol, baseUrl: `http://127.0.0.1:${PORT}/model`, apiKey },
        cwd: "/workspace",
        timeoutMs: 60_000,
        mcpServers: [{ name: "check", url: `http://127.0.0.1:${PORT}/mcp` }],
        onActivity: (a) => activity.push(a),
      });
    const done = await run(KEY);
    const requests = (await sb.readFile(LOG)).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; path: string; key?: string; rpc?: string; beta?: string; body: Record<string, unknown> });
    const calls = requests.filter((r) => r.path === agent.endpoint);
    const seen = `the stand-in saw: ${requests.map((r) => `${r.method} ${r.path}${r.rpc ? ` ${r.rpc}` : ""}`).join(", ") || "no request"}`;
    check("calls the model at the run's address, with the run's key", calls.length > 0 && calls.every((r) => r.key === KEY), seen);
    // What a sandbox with allowed hosts may ask of its provider (docs/security.md, "What the provider may open").
    const unfit = calls.flatMap((r) => {
      const refused = opensAddress(r.body, agent.protocol, r.beta);
      const found = refused ? [refused] : [];
      withinReach(r.body, { providerId: "", model: "", protocol: agent.protocol, baseUrl: "https://api.openai.com/v1", apiKey: "" }, false, (what) => found.push(what));
      return found;
    });
    check("sends nothing that the model gateway refuses or leaves out", unfit.length === 0, `it sent ${[...new Set(unfit)].join(", ")}`);
    check("uses an MCP tool without asking, and reports it", requests.some((r) => r.rpc === "tools/call") && activity.some((a) => a.kind === "tool" && a.tool.includes("lookup")), seen);
    check("hands back its answer", done.exitCode === 0 && done.stdout.includes("lookup-result-7431"), `exit ${done.exitCode}: ${done.stdout}\n     ${done.stderr}`);
    // An agent that never found the model has no refusal to report, and would only wait for the time limit again.
    const refused = calls.length ? await run(`${KEY}_refused`) : { exitCode: 0, stdout: "not tried: it made no call", stderr: "" };
    check("says why when a call is refused", refused.exitCode !== 0 && refused.stderr.includes("This key is refused on purpose."), `exit ${refused.exitCode}: ${refused.stderr || refused.stdout}`);
  } finally {
    await sb.destroy();
  }
  return { report: lines.join("\n"), failed };
}

const results = await Promise.all((Object.keys(AGENTS) as (keyof typeof AGENTS)[]).map(checkAgent));
console.log(results.map((r) => r.report).join("\n\n"));
const failed = results.reduce((sum, r) => sum + r.failed, 0);
console.log(failed ? `\n${failed} check(s) failed` : `\nGustwork can run both agent CLIs in ${image}.`);
process.exit(failed ? 1 : 0);
