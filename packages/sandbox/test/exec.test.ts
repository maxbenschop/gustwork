import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_OUTPUT_BYTES, WHOLE_OUTPUT_BYTES, type SandboxProcess } from "@gustwork/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { run, stream } from "../src/exec";
import { DockerSandboxProvider } from "../src/index";

/**
 * A command decides for itself how much it prints and whether it reads what it is given. Neither
 * may end the worker, which every other run shares (gustwork#371): vitest fails this file on an
 * error nobody handled.
 */
const sh = (script: string, opts?: Parameters<typeof run>[2]) => run("sh", ["-c", script], opts);
/** Prints `bytes` bytes, the last of them "the end". */
const print = (bytes: number) => `head -c ${bytes - 7} /dev/zero | tr '\\0' x; printf 'the end'`;

describe("running a command on this machine", () => {
  it("returns the exit code, stdout and stderr", async () => {
    expect(await sh("cat; echo err >&2; exit 3", { stdin: "in ✓" })).toEqual({ exitCode: 3, stdout: "in ✓", stderr: "err\n" });
  });

  it("keeps the end of an output that is longer than the limit, and hands all of it to onStdout", async () => {
    const more = MAX_OUTPUT_BYTES + 1_000_000;
    const r = await sh(`${print(more)}; { ${print(more)}; } >&2; exit 1`);
    expect({ exitCode: r.exitCode, truncated: r.truncated, stdout: r.stdout.length, stderr: r.stderr.length }).toEqual({ exitCode: 1, truncated: true, stdout: MAX_OUTPUT_BYTES, stderr: MAX_OUTPUT_BYTES });
    expect([r.stdout.slice(-8), r.stderr.slice(-8)]).toEqual(["xthe end", "xthe end"]);

    let seen = 0;
    const s = await stream("sh", ["-c", print(more)], (chunk) => void (seen += chunk.length), { maxOutput: 10 });
    expect({ ...s, seen }).toEqual({ exitCode: 0, stdout: "xxxthe end", stderr: "", truncated: true, seen: more });
  });

  it("survives a command that ends without reading its input", async () => {
    // More than a pipe holds, so the rest is still being written when the command is gone.
    expect(await sh("echo no thanks; exit 4", { stdin: "x".repeat(5_000_000) })).toEqual({ exitCode: 4, stdout: "no thanks\n", stderr: "" });
  });

  it("fails like the command would when it can't be started", async () => {
    expect(await run("gustwork-no-such-command", [], { stdin: "x" })).toEqual({ exitCode: 1, stdout: "", stderr: "spawn gustwork-no-such-command ENOENT" });
  });

  it("stops a command that prints forever at its time limit", async () => {
    const r = await sh("exec yes", { timeoutMs: 500, maxOutput: 1000 });
    expect(r).toMatchObject({ exitCode: 1, truncated: true });
    expect(r.stdout.length).toBe(1000);
  });
});

describe("a Docker sandbox", () => {
  let dir: string;
  let docker: string;
  // Runs `docker exec … sh -lc <command>` and `docker exec <id> cat <file>` here instead of in a container.
  const DOCKER = `#!/bin/sh
case "$1" in
  run) echo box ;;
  exec) while [ "$1" != box ]; do shift; done; shift; exec "$@" ;;
esac
`;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "gustwork-exec-"));
    docker = join(dir, "docker");
    writeFileSync(docker, DOCKER);
    chmodSync(docker, 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => void vi.unstubAllEnvs());
  const sandbox = () => new DockerSandboxProvider({ image: "gustwork-sandbox:local", docker }).create();

  const PRINTED = 50_000_000;
  /** Pauses the process at its first output, and says what came after that. */
  const paused = async (proc: SandboxProcess) => {
    const exit = new Promise<number>((r) => proc.onExit(r));
    const got = { bytes: 0 };
    await new Promise<void>((started) =>
      proc.onData((d) => {
        if (!got.bytes) proc.pause!(), started();
        got.bytes += d.length;
      }),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(got.bytes).toBeLessThan(PRINTED / 2);
    return { exit, got };
  };
  /** The part of Docker's API a terminal uses, with a shell that prints PRINTED bytes and exits with 5. */
  const engine = async () => {
    const server = createServer((req, res) => void res.writeHead(req.method === "POST" ? 201 : 200).end('{"Id":"1","ExitCode":5}'));
    server.on("upgrade", (_req, socket) => {
      socket.on("error", () => {});
      socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
      socket.end(Buffer.alloc(PRINTED));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    vi.stubEnv("DOCKER_HOST", `tcp://127.0.0.1:${(server.address() as { port: number }).port}`);
    return server;
  };

  it("keeps as much of the output as it is asked for, however the command is run", async () => {
    const box = await sandbox();
    for (const opts of [{}, { onStdout: () => {} }, { timeoutMs: 20_000 }, { signal: new AbortController().signal }]) {
      expect(await box.exec("echo a lot of output", { ...opts, maxOutput: 7 })).toEqual({ exitCode: 0, stdout: "output\n", stderr: "", truncated: true });
      expect(await box.exec("echo a lot of output", opts)).toEqual({ exitCode: 0, stdout: "a lot of output\n", stderr: "" });
    }
  });

  it("reads a large file whole, and refuses one that is too large rather than give the end of it", async () => {
    const box = await sandbox();
    const file = join(dir, "file");
    writeFileSync(file, "x".repeat(MAX_OUTPUT_BYTES + 1));
    expect((await box.readFile(file)).length).toBe(MAX_OUTPUT_BYTES + 1);
    writeFileSync(file, Buffer.alloc(WHOLE_OUTPUT_BYTES + 1, "x"));
    await expect(box.readFile(file)).rejects.toThrow(`readFile ${file}: over 64 MB, too large to read`);
  });

  it("holds a process's output while it is paused, and gives all of it after", async () => {
    const box = await sandbox();
    const server = await engine();
    try {
      for (const opts of [{}, { pty: { cols: 80, rows: 24 } }]) {
        const proc = await box.spawn!(["sh", "-c", `head -c ${PRINTED} /dev/zero; exit 5`], opts);
        const { exit, got } = await paused(proc);
        proc.resume!();
        expect(await exit).toBe(5);
        expect(got.bytes).toBe(PRINTED);
      }
    } finally {
      server.close();
    }
  });

  it("ends a process that is stopped while it is paused", async () => {
    const box = await sandbox();
    const server = await engine();
    try {
      for (const opts of [{}, { pty: { cols: 80, rows: 24 } }]) {
        const proc = await box.spawn!(["sh", "-c", `head -c ${PRINTED} /dev/zero; exec sleep 30`], opts);
        const { exit } = await paused(proc);
        proc.kill();
        await exit;
      }
    } finally {
      server.close();
    }
  });

  it("reports a process it can't start as ended", async () => {
    const box = await sandbox();
    rmSync(docker);
    const proc = await box.spawn!(["sh"]);
    await new Promise((r) => setImmediate(r));
    expect(await new Promise<number>((r) => proc.onExit(r))).not.toBe(0);
  });
});
