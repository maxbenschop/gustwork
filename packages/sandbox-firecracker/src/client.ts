import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { execResult, OutputTail, WHOLE_OUTPUT_BYTES, type ExecResult, type Sandbox, type SandboxProcess, type SpawnOptions } from "@gustwork/core";
import { encodeData, encodeFrame, Frame, frameDecoder, type StartRequest } from "./frames";

export interface AgentAddress {
  host: string;
  port: number;
}

interface Running {
  socket: Socket;
  /** Resolves with the exit code; a lost connection counts as 1. */
  exit: Promise<number>;
  kill(): void;
}

const CONNECT_TIMEOUT_MS = 10_000;

/** Starts one process through the guest agent. Rejects only when the agent cannot be reached. */
function start(address: AgentAddress, req: StartRequest, on: { stdout(chunk: Buffer): void; stderr(chunk: Buffer): void }): Promise<Running> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address.host, port: address.port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => socket.destroy(new Error(`no answer from the guest agent at ${address.host}:${address.port}`)), CONNECT_TIMEOUT_MS);
    let connected = false;
    let code: number | undefined;
    let done!: (code: number) => void;
    const exit = new Promise<number>((r) => (done = r));
    const decode = frameDecoder((type, payload) => {
      if (type === Frame.STDOUT) on.stdout(Buffer.from(payload));
      else if (type === Frame.STDERR) on.stderr(Buffer.from(payload));
      else if (type === Frame.EXIT) code = Number(payload.toString()) || 0;
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        decode(chunk);
      } catch (err) {
        socket.destroy(err as Error);
      }
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      connected = true;
      socket.write(encodeFrame(Frame.START, JSON.stringify(req)));
      resolve({
        socket,
        exit,
        kill: () => {
          if (socket.destroyed || code !== undefined) return;
          socket.write(encodeFrame(Frame.KILL));
          // The agent kills with TERM, then KILL two seconds on. If even that gets no answer, give up on it.
          setTimeout(() => socket.destroy(), 8000).unref();
        },
      });
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      if (!connected) reject(err);
    });
    socket.on("close", () => done(code ?? 1));
  });
}

/** A sandbox reached through the guest agent: a microVM, or (in tests) anything else that runs the agent. */
export class AgentSandbox implements Sandbox {
  constructor(
    readonly id: string,
    private address: AgentAddress,
    private hooks: { destroy(): Promise<void>; adopt?(runId: string): Promise<void> },
  ) {}

  /** Runs `argv` to completion, collecting its output. */
  private async run(
    argv: string[],
    opts: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; onStdout?: (chunk: string) => void; signal?: AbortSignal; maxOutput?: number } = {},
  ): Promise<ExecResult> {
    if (opts.signal?.aborted) return { exitCode: 130, stdout: "", stderr: "aborted" };
    const decoder = new StringDecoder("utf8");
    const out = new OutputTail(opts.maxOutput);
    const err = new OutputTail(opts.maxOutput);
    let proc: Running;
    try {
      proc = await start(this.address, { argv, env: opts.env, cwd: opts.cwd, marker: randomUUID() }, {
        stdout: (chunk) => {
          out.push(chunk);
          const text = opts.onStdout && decoder.write(chunk);
          if (text) opts.onStdout!(text);
        },
        stderr: (chunk) => err.push(chunk),
      });
    } catch (e) {
      return { exitCode: 1, stdout: "", stderr: `sandbox ${this.id} is unreachable: ${e instanceof Error ? e.message : String(e)}` };
    }
    let stopped: string | undefined;
    const onAbort = () => ((stopped ??= "aborted"), proc.kill());
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    const timer = opts.timeoutMs ? setTimeout(() => ((stopped ??= `timed out after ${opts.timeoutMs} ms`), proc.kill()), opts.timeoutMs) : undefined;
    try {
      if (opts.stdin) for (const f of encodeData(Frame.STDIN, opts.stdin)) proc.socket.write(f);
      proc.socket.write(encodeFrame(Frame.STDIN_END));
      const code = await proc.exit;
      const rest = opts.onStdout && decoder.end();
      if (rest) opts.onStdout!(rest);
      const r = execResult(stopped ? code || 124 : code, out, err);
      return stopped ? { ...r, stderr: r.stderr || stopped } : r;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  exec(cmd: string, opts: Parameters<Sandbox["exec"]>[1] = {}) {
    return this.run(["sh", "-lc", cmd], opts);
  }

  async spawn(cmd: string[], opts: SpawnOptions = {}): Promise<SandboxProcess> {
    const data: ((chunk: Uint8Array) => void)[] = [];
    const errors: ((chunk: Uint8Array) => void)[] = [];
    // Output that arrives before anyone listens is kept for the first listener.
    const early: { data: Buffer[]; errors: Buffer[] } = { data: [], errors: [] };
    const env = opts.pty ? { TERM: opts.pty.term ?? "xterm-256color", ...opts.env } : opts.env;
    const proc = await start(this.address, { argv: cmd, env, cwd: opts.cwd, pty: opts.pty && { cols: opts.pty.cols, rows: opts.pty.rows }, marker: randomUUID() }, {
      stdout: (chunk) => (data.length ? data.forEach((fn) => fn(chunk)) : void early.data.push(chunk)),
      stderr: (chunk) => (errors.length ? errors.forEach((fn) => fn(chunk)) : void early.errors.push(chunk)),
    });
    const send = (frames: Buffer[]) => {
      if (!proc.socket.writable) return;
      for (const f of frames) proc.socket.write(f);
    };
    return {
      write: (chunk) => send(encodeData(Frame.STDIN, chunk)),
      end: () => send([encodeFrame(Frame.STDIN_END)]),
      resize: (cols, rows) => void (opts.pty && send([encodeFrame(Frame.RESIZE, JSON.stringify({ cols, rows }))])),
      onData: (fn) => {
        data.push(fn);
        for (const chunk of early.data.splice(0)) fn(chunk);
      },
      onStderr: (fn) => {
        errors.push(fn);
        for (const chunk of early.errors.splice(0)) fn(chunk);
      },
      onExit: (fn) => void proc.exit.then(fn),
      pause: () => void proc.socket.pause(),
      resume: () => void proc.socket.resume(),
      kill: () => {
        proc.kill();
        // The agent's last word, the exit code, comes after the output.
        proc.socket.resume();
      },
    };
  }

  async readFile(path: string) {
    const r = await this.run(["cat", "--", path], { maxOutput: WHOLE_OUTPUT_BYTES });
    if (r.exitCode !== 0) throw new Error(`readFile ${path}: ${r.stderr}`);
    if (r.truncated) throw new Error(`readFile ${path}: over ${WHOLE_OUTPUT_BYTES / 1024 ** 2} MB, too large to read`);
    return r.stdout;
  }

  async writeFile(path: string, content: string) {
    const r = await this.run(["sh", "-c", 'mkdir -p "$1" && cat > "$2"', "sh", dirname(path), path], { stdin: content });
    if (r.exitCode !== 0) throw new Error(`writeFile ${path}: ${r.stderr}`);
  }

  destroy() {
    return this.hooks.destroy();
  }

  async adopt(runId: string) {
    await this.hooks.adopt?.(runId);
  }
}
