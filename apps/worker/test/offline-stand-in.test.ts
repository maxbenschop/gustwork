import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBlueprints, REPO_DIR, runBlueprint, type EngineDeps, type RunEvent, type Sandbox } from "@gustwork/core";
import { GitHubApp, GitHubForge } from "@gustwork/forge-github";

/**
 * scripts/offline-e2e.sh fails when Gustwork asks its stand-in for GitHub something that has no
 * answer there. It needs every image, so it only runs on the way to `main`: a request a pull
 * request added stayed unnoticed until then (gustwork#434). This puts what a run asks of GitHub to
 * the same stand-in in every test run.
 */

const REPO = "acme/demo";
const fromRoot = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "gustwork-stand-in-"));
let standIn: ChildProcess;
let web = "";
let forge: GitHubForge;

beforeAll(async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const appKey = join(dir, "app.pub");
  writeFileSync(appKey, publicKey);
  standIn = spawn(process.execPath, [fromRoot("scripts/offline-e2e/stubs.mjs")], {
    env: { PATH: process.env.PATH, TMPDIR: dir, STUB_PORT: "0", STUB_APP_ID: "4242", STUB_APP_PUBLIC_KEY_FILE: appKey },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise<string>((resolve, reject) => {
    let said = "";
    standIn.stdout!.on("data", (chunk) => {
      const listening = /listening on (\d+)\n/.exec((said += chunk));
      if (listening) resolve(listening[1]!);
    });
    standIn.once("exit", (code) => reject(new Error(`the stand-in stopped with ${code}`)));
  });
  web = `http://127.0.0.1:${port}`;
  const api = `${web}/api/v3`;
  forge = new GitHubForge(new GitHubApp({ appId: "4242", privateKey, api }).session(), { api, web });
}, 60_000);

afterAll(() => {
  standIn?.kill();
  rmSync(dir, { recursive: true, force: true });
});

/** A sandbox that is a directory on this machine. */
function localSandbox(): { sandbox: Sandbox; repo: string } {
  const home = join(dir, "sandbox");
  const repo = join(home, "repo");
  mkdirSync(home);
  const sandbox: Sandbox = {
    id: "local",
    async exec(cmd, o) {
      const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], {
        cwd: o?.cwd?.replace(REPO_DIR, repo) ?? home,
        encoding: "utf8",
        input: o?.stdin,
        env: { ...process.env, ...o?.env, GIT_TERMINAL_PROMPT: "0" },
      });
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
    readFile: async (path) => readFileSync(path.replace(REPO_DIR, repo), "utf8"),
    writeFile: async (path, content) => writeFileSync(path.replace(REPO_DIR, repo), content),
    destroy: async () => {},
  };
  return { sandbox, repo };
}

describe("the stand-in for GitHub in the offline test", () => {
  it("has an answer for everything a run asks of GitHub", { timeout: 60_000 }, async () => {
    const { sandbox, repo } = localSandbox();
    const remote = await forge.gitRemote(REPO);
    const events: RunEvent[] = [];
    const deps: EngineDeps = {
      sandboxes: { create: async () => sandbox },
      harness: {
        name: "scripted-agent",
        async run() {
          writeFileSync(join(repo, "NOTES.md"), "A note.\n"); // the check in the stand-in's repository wants this file
          return { exitCode: 0, stdout: "done", stderr: "" };
        },
      },
      forge,
      // The worker's git gateway adds the credential; there is none here.
      origin: () => ({ url: remote.url, gitConfig: { "http.extraHeader": `authorization: ${remote.headers.authorization}` } }),
      chat: { complete: async () => JSON.stringify({ summary: "Looked at it.", findings: [{ file: "NOTES.md", line: 1, severity: "should_fix", title: "Say more", explanation: "It is short." }] }) },
      tools: { open: async () => ({ servers: [], pending: () => [], close: () => {} }) },
      prompts: async (ref) => ref,
      clock: { sleep: async () => {}, now: () => 0 },
    };
    const blueprint = (await loadBlueprints(fromRoot("blueprints"))).get("implement-plan")!;
    const result = await runBlueprint(blueprint, { repo: REPO, base: "main", branch: "gustwork/notes", plan: "Write NOTES.md." }, { model: "m", protocol: "openai", baseUrl: "http://llm", apiKey: "k" }, deps, (e) => void events.push(e));
    expect(result).toMatchObject({ status: "succeeded" });
    expect(events.find((e) => e.type === "ci.result")).toMatchObject({ outcome: "passed" });

    // What the worker asks around a run: who its commits are by, and how the pull request stands.
    const author = await forge.commitAuthor(REPO).catch(() => undefined);
    const pull = await forge.pullRequestStatus({ repo: REPO, pr: 1 });

    const seen = (await (await fetch(`${web}/_state`)).json()) as { unknown: string[]; unauthorized: string[]; reviews: unknown[] };
    expect({ unknown: seen.unknown, unauthorized: seen.unauthorized }).toEqual({ unknown: [], unauthorized: [] });
    expect(author).toEqual({ name: "gustwork-offline[bot]", email: expect.stringMatching(/^\d+\+gustwork-offline\[bot\]@/) });
    expect(pull).toMatchObject({ state: "open", base: "main" });
    expect(seen.reviews).toHaveLength(1);
  });
});
