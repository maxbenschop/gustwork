import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WHOLE_OUTPUT_BYTES } from "@gustwork/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentSandbox } from "../src/client";

/**
 * The guest agent as a plain local process, talking to the real client. No pty
 * here (that needs util-linux `script`): the conformance suite covers it in a
 * Linux container.
 */
describe("guest agent", () => {
  let agent: ChildProcess;
  let sandbox: AgentSandbox;
  const dir = mkdtempSync(join(tmpdir(), "gustwork-agent-"));

  beforeAll(async () => {
    agent = spawn(process.execPath, [join(import.meta.dirname, "../src/guest/agent.cjs"), "--port", "0", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<number>((resolve, reject) => {
      agent.once("error", reject);
      agent.stdout!.setEncoding("utf8").on("data", (d: string) => {
        const m = /listening on (\d+)/.exec(d);
        if (m) resolve(Number(m[1]));
      });
    });
    sandbox = new AgentSandbox("local", { host: "127.0.0.1", port }, { destroy: async () => {} });
  });

  afterAll(() => {
    agent?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs a command with cwd, env and stdin", async () => {
    const r = await sandbox.exec('printf "%s|" "$GREETING"; cat; echo err >&2; exit 3', { cwd: dir, env: { GREETING: "it's here" }, stdin: "from stdin ✓" });
    expect(r).toEqual({ exitCode: 3, stdout: "it's here|from stdin ✓", stderr: "err\n" });
    expect((await sandbox.exec("pwd -P", { cwd: dir })).stdout.trim()).toMatch(/gustwork-agent-/);
  });

  it("gives a command without stdin an empty one, and streams output", async () => {
    const chunks: string[] = [];
    const r = await sandbox.exec("cat; echo one; sleep 0.3; echo two", { onStdout: (c) => chunks.push(c) });
    expect(r.stdout).toBe("one\ntwo\n");
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("fails when cwd or the command does not exist", async () => {
    const cwd = await sandbox.exec("true", { cwd: "/no/such/dir" });
    expect(cwd.exitCode).toBe(126);
    expect(cwd.stderr).toContain("/no/such/dir");
    const proc = await sandbox.spawn(["/no/such/command"]);
    expect(await new Promise<number>((r) => proc.onExit(r))).toBe(127);
  });

  it("keeps large input and output intact", async () => {
    const big = "0123456789".repeat(300_000);
    const r = await sandbox.exec("cat", { stdin: big });
    expect(r.stdout.length).toBe(big.length);
    expect(r.stdout === big).toBe(true);
  });

  it("keeps the end of an output longer than asked for, and reads no file that is too large", async () => {
    expect(await sandbox.exec("echo a lot of output; echo a lot of errors >&2", { maxOutput: 7 })).toEqual({ exitCode: 0, stdout: "output\n", stderr: "errors\n", truncated: true });
    const file = join(dir, "large");
    writeFileSync(file, Buffer.alloc(WHOLE_OUTPUT_BYTES + 1, "x"));
    await expect(sandbox.readFile(file)).rejects.toThrow("over 64 MB, too large to read");
  }, 30_000);

  it("returns the exit code of a command that ends without reading its input", async () => {
    expect(await sandbox.exec("exit 3", { stdin: "x".repeat(5_000_000) })).toEqual({ exitCode: 3, stdout: "", stderr: "" });
  });

  it("stops the command on a timeout and on abort", async () => {
    const started = Date.now();
    const timedOut = await sandbox.exec("sleep 30 & sleep 30", { timeoutMs: 300 });
    expect(timedOut.exitCode).not.toBe(0);
    expect(timedOut.stderr).toContain("timed out");
    const abort = new AbortController();
    const running = sandbox.exec("sleep 30", { signal: abort.signal });
    setTimeout(() => abort.abort(), 200);
    expect((await running).exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await sandbox.exec("true", { signal: abort.signal })).toEqual({ exitCode: 130, stdout: "", stderr: "aborted" });
  });

  it("does not wait for a background process that holds the output open", async () => {
    const started = Date.now();
    const r = await sandbox.exec("sleep 5 & echo started");
    expect(r).toMatchObject({ exitCode: 0, stdout: "started\n" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("pipes bytes through a spawned process", async () => {
    const proc = await sandbox.spawn(["sh", "-c", "cat; echo to-stderr >&2; exit 4"]);
    let out = "";
    let err = "";
    proc.onData((d) => (out += Buffer.from(d).toString()));
    proc.onStderr((d) => (err += Buffer.from(d).toString()));
    const exit = new Promise<number>((r) => proc.onExit(r));
    proc.write("one\n");
    proc.write(new TextEncoder().encode("two\n"));
    proc.end();
    expect(await exit).toBe(4);
    expect(out).toBe("one\ntwo\n");
    expect(err).toBe("to-stderr\n");
  });

  it("holds a process's output while it is paused, and gives all of it after", async () => {
    const PRINTED = 50_000_000;
    for (const stop of [false, true]) {
      const proc = await sandbox.spawn(["sh", "-c", `head -c ${PRINTED} /dev/zero; ${stop ? "exec sleep 30" : "exit 5"}`]);
      const exit = new Promise<number>((r) => proc.onExit(r));
      let got = 0;
      await new Promise<void>((started) =>
        proc.onData((d) => {
          if (!got) proc.pause!(), started();
          got += d.length;
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(got).toBeLessThan(PRINTED / 2);
      if (stop) proc.kill();
      else proc.resume!();
      const code = await exit;
      if (!stop) expect({ code, got }).toEqual({ code: 5, got: PRINTED });
    }
  });

  it("kill ends a spawned process", async () => {
    const proc = await sandbox.spawn(["sleep", "30"]);
    const exit = new Promise<number>((r) => proc.onExit(r));
    proc.kill();
    expect(await exit).not.toBe(0);
  });

  it("writes and reads files", async () => {
    const path = join(dir, "nested/deeper/file.txt");
    const content = `"quotes" $HOME \`ticks\` ✓\n${"x".repeat(100_000)}`;
    await sandbox.writeFile(path, content);
    expect(await sandbox.readFile(path)).toBe(content);
    await expect(sandbox.readFile(join(dir, "missing"))).rejects.toThrow(/missing/);
  });

  it("reports an unreachable agent as a failed command", async () => {
    const gone = new AgentSandbox("gone", { host: "127.0.0.1", port: 1 }, { destroy: async () => {} });
    const r = await gone.exec("true");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("unreachable");
  });
});
