/**
 * Checks attaching to a sandbox on this machine against the real provider (GUSTWORK_SANDBOX_PROVIDER,
 * Docker by default) and Postgres:
 * a run whose "agent" sleeps is taken over, driven through the browser terminal
 * gateway and over SSH, handed back and kept after it ends.
 * Run with `pnpm --filter @gustwork/worker check:attach` (needs DATABASE_URL with the schema pushed, and `ssh`).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { deriveHostKey, newAttachToken, SshGateway, TerminalGateway } from "@gustwork/attach";
import { parseBlueprint, runBlueprint, type Forge, type RunEvent, type Sandbox } from "@gustwork/core";
import { createDb, runs, sandboxSessions, takeovers, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { LiveSandboxes } from "../src/attach";
import { sandboxProviderName, startSandboxBackend } from "../src/sandbox-backend";

const sh = promisify(execFile);
const image = process.env.GUSTWORK_SANDBOX_IMAGE ?? "gustwork-sandbox:local";
const db = createDb();
const SECRET = "sk-check-attach-0123456789";

let failed = 0;
const check = (label: string, pass: boolean, detail = "") => {
  if (!pass) failed++;
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${pass || !detail ? "" : `\n     ${detail.slice(0, 400)}`}`);
};
const until = async <T>(what: string, probe: () => Promise<T | undefined | false | null>, ms = 30_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await probe();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const [ws] = await db.insert(workspaces).values({ name: "check-attach", repo: "gustwork/check" }).returning();
const [run] = await db.insert(runs).values({ workspaceId: ws!.id, blueprint: "check", status: "running", model: "none", harness: "fake", branch: "gustwork/check-attach" }).returning();
const runId = run!.id;
const row = async () => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!;

const live = new LiveSandboxes(db, { endpoints: { terminal: "ws://check" }, lingerMs: 60_000, pollMs: 100 });
const terminals = new TerminalGateway({ authorize: live.authorize });
const ssh = new SshGateway({ hostKey: deriveHostKey(Buffer.alloc(32, 9)).privateKey, authorize: live.authorize });
const wsPort = await terminals.listen(0, "127.0.0.1");
const sshPort = await ssh.listen(0, "127.0.0.1");
await live.start();

/** What the web app does after its permission check. */
const credential = async (via: "terminal" | "ssh") => {
  const { token, hash } = newAttachToken();
  await db.insert(sandboxSessions).values({ runId, userName: "Max", userEmail: "max@example.com", via, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000) });
  return token;
};

/** One browser terminal: sends `input`, resolves with everything shown until the socket closes or `done` matches. */
const terminal = (token: string, input: string, done: RegExp) =>
  new Promise<{ output: string; control: string[] }>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${wsPort}`);
    socket.binaryType = "arraybuffer";
    let output = "";
    const control: string[] = [];
    const finish = () => resolve({ output, control });
    socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token, cols: 100, rows: 30 }));
    socket.onclose = finish;
    socket.onmessage = (e) => {
      if (typeof e.data === "string") {
        control.push(e.data);
        if (JSON.parse(e.data).type === "ready") socket.send(JSON.stringify({ type: "input", data: input }));
      } else {
        output += Buffer.from(e.data as ArrayBuffer).toString();
        if (done.test(output)) socket.close();
      }
    };
  });

const sshArgs = (token: string) => ["-p", String(sshPort), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "BatchMode=yes", `${token}@127.0.0.1`];

const blueprint = parseBlueprint(`
name: check
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: work, kind: agent, prompt: "Do the task." }
`);
const prompts: string[] = [];
const events: RunEvent[] = [];
const watched = live.begin(runId, { secrets: [SECRET], cleanup: () => {} });
// Nothing here needs the network locked down (check:egress covers that), so the backend starts open.
const backend = await startSandboxBackend({ ...process.env, GUSTWORK_K8S_NAMESPACE: process.env.GUSTWORK_K8S_CHECK_NAMESPACE ?? "gustwork-check" }, { image, proxyPort: 13129, open: true });
const docker = backend.provider;
let box: Sandbox | undefined;

try {
  const finished = runBlueprint(
    blueprint,
    { repo: "gustwork/check", base: "main", branch: "gustwork/check-attach" },
    { model: "none", protocol: "openai", baseUrl: "http://none", apiKey: SECRET },
    {
      sandboxes: watched.provide({
        create: async (o) => {
          const sb = await docker.create(o);
          box = sb;
          await sb.exec("git init -q /workspace/repo && cd /workspace/repo && git config user.name bot && git config user.email bot@gustwork.local && echo one > a.txt && git add -A && git commit -qm init");
          return sb;
        },
      }),
      takeovers: watched.control,
      harness: {
        name: "fake",
        // The first turn "works" until it is stopped; the second finishes at once.
        run: async (sb, input) => {
          prompts.push(input.prompt);
          if (prompts.length > 1) return { exitCode: 0, stdout: "done", stderr: "" };
          input.onActivity?.({ kind: "tool", tool: "Bash", target: "sleep 300" });
          return sb.exec("sleep 300", { signal: input.signal });
        },
      },
      forge: { gitRemote: async () => ({ url: "", headers: {} }), openPullRequest: async () => ({ number: 1, url: "" }), ciStatus: async () => ({ state: "success", failures: "" }), postReview: async () => {} } as unknown as Forge,
      origin: () => ({ url: "" }),
      chat: { complete: async () => "" },
      prompts: async (ref) => ref,
      // No grace period here: the fake agent has no tool call to finish.
      clock: { sleep: async () => {}, now: () => Date.now() },
    },
    async (e) => {
      events.push(e);
      await watched.onEvent(e);
    },
  );

  const sandboxId = await until("the sandbox to be published", async () => (await row()).sandboxId);
  check("the run row says where to attach", (await row()).sandboxEndpoints?.terminal === "ws://check");

  const refused = await terminal(await credential("terminal"), "", /never/);
  check("no browser shell while the agent works", refused.control.some((c) => c.includes('"error"')), refused.control.join());

  const t0 = Date.now();
  const [takeover] = await db.insert(takeovers).values({ runId, userName: "Max" }).returning();
  await until("the run to be taken over", async () => (await row()).status === "taken_over");
  check(`take over stops the agent (${Date.now() - t0} ms)`, events.some((e) => e.type === "takeover.started" && e.by === "Max"));
  // Only the container's own `sleep infinity` remains.
  // The agent's processes get TERM as the take-over lands, so give them a moment to go.
  const left = await until("the agent's command to stop", async () => ((await box!.exec("pgrep -c sleep")).stdout.trim() === "1" ? "1" : undefined), 10_000).catch(() => "still running");
  check("nothing of the agent's command is left running", left === "1", String(left));

  const token = await credential("terminal");
  const shell = await terminal(token, `echo two >> a.txt; echo new > human.txt; echo "who=$GIT_AUTHOR_NAME <$GIT_AUTHOR_EMAIL> in $PWD"; echo key=${SECRET}; stty size; echo END\n`, /\r\nEND\r\n/);
  check("the driver gets a shell in the repository, as themselves", shell.output.includes("who=Max <max@example.com> in /workspace/repo"), shell.output);
  check("the shell has a terminal of the browser's size", shell.output.includes("30 100"), shell.output);
  check("known secrets are masked in the browser stream", shell.output.includes("key=[REDACTED]") && !shell.output.includes(`key=${SECRET}`), shell.output);
  const again = await terminal(token, "", /never/);
  check("a terminal credential works once", again.control.some((c) => c.includes('"error"')), again.control.join());

  const sshToken = await credential("ssh");
  const viaSsh = await sh("ssh", [...sshArgs(sshToken), "cat human.txt; pwd; echo $GIT_COMMITTER_NAME"]).catch((e) => ({ stdout: "", stderr: String(e) }));
  check("ssh runs commands in the sandbox with a token as the user name", viaSsh.stdout === "new\n/workspace/repo\nMax\n", viaSsh.stdout + viaSsh.stderr);
  const code = await sh("ssh", [...sshArgs(sshToken), "exit 7"]).then(() => 0, (e: { code?: number }) => e.code);
  check("ssh passes the exit code back", code === 7, String(code));
  const bad = await sh("ssh", [...sshArgs("0".repeat(40)), "true"]).then(() => "connected", () => "refused");
  check("ssh refuses an unknown token", bad === "refused");
  // An editor's remote server listens on the sandbox's loopback; reach one through a forwarded port.
  await box!.exec("nohup python3 -m http.server 8123 --bind 127.0.0.1 >/dev/null 2>&1 &", { cwd: "/workspace/repo" });
  const forward = execFile("ssh", ["-N", "-L", "18123:127.0.0.1:8123", ...sshArgs(sshToken)]);
  const fetched = await until("the forwarded port", () => fetch("http://127.0.0.1:18123/human.txt").then((r) => r.text(), () => undefined), 15_000).catch((e) => String(e));
  forward.kill();
  check("ssh forwards a local port to the sandbox's loopback", fetched === "new\n", fetched);

  const open = terminal(await credential("terminal"), "", /never/);
  await new Promise((r) => setTimeout(r, 500));
  await db.update(takeovers).set({ handedBackAt: new Date(), note: "a.txt needed a second line" }).where(eq(takeovers.id, takeover!.id));
  const closed = await open;
  check("handing back closes the driver's browser terminal", closed.control.some((c) => c.includes("handed back")), closed.control.join());
  const result = await finished;
  check("the run finishes after the hand-back", result.status === "succeeded", result.error);
  check("the agent is told the note", prompts[1]?.includes("a.txt needed a second line") ?? false);
  check("the agent is shown the diff, including new files", Boolean(prompts[1]?.includes("+two") && prompts[1]?.includes("human.txt")), prompts[1]);
  const [done] = await db.select().from(takeovers).where(eq(takeovers.id, takeover!.id));
  check("the take-over is on record with its file count", Boolean(done?.startedAt && done.endedAt) && done?.filesChanged === 2, JSON.stringify(done));
  const sessions = await db.select().from(sandboxSessions).where(eq(sandboxSessions.runId, runId));
  const used = sessions.filter((s) => s.connectedAt);
  check("every session is on record", used.length === 3 && used.every((s) => s.endedAt && s.clientIp) && used.find((s) => s.via === "ssh")!.connections >= 3, JSON.stringify(sessions.map((s) => [s.via, s.connections, s.connectedAt, s.endedAt])));

  await watched.end(true);
  check("the sandbox is kept after the run", Boolean((await row()).sandboxId && (await row()).sandboxExpiresAt));
  const kept = await terminal(await credential("terminal"), "cat a.txt; echo END\n", /\r\nEND\r\n/);
  check("a kept sandbox still gives a shell", kept.output.includes("one\r\ntwo"), kept.output);
  // Leaving restarts the clock, so wait for that before winding it forward.
  await until("the last session to be closed", async () => (await db.select().from(sandboxSessions).where(eq(sandboxSessions.runId, runId))).every((s) => !s.connectedAt || s.endedAt));
  await new Promise((r) => setTimeout(r, 300));
  await db.update(runs).set({ sandboxExpiresAt: new Date(Date.now() - 1000) }).where(eq(runs.id, runId));
  await until("the kept sandbox to be removed", async () => !(await row()).sandboxId, 20_000);
  const gone = await until("the sandbox to be gone", async () => !(await backend.list()).some((s) => s.id === sandboxId), 20_000).then(() => true, () => false);
  check("the sandbox is removed when its time is up", gone);
} catch (err) {
  failed++;
  console.error(err);
} finally {
  await live.stop();
  await terminals.close();
  await ssh.close();
  await backend.close();
  await db.delete(workspaces).where(eq(workspaces.id, ws!.id));
}
console.log(failed ? `${failed} check(s) failed` : `attaching to a sandbox works (${sandboxProviderName(process.env)})`);
process.exit(failed ? 1 : 0);
