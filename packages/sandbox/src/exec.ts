import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { execResult, OutputTail, type ExecResult } from "@gustwork/core";

type Opts = { stdin?: string; timeoutMs?: number; signal?: AbortSignal; maxOutput?: number };

export const run = (bin: string, args: string[], opts: Opts = {}): Promise<ExecResult> => stream(bin, args, undefined, opts);

/** Like `run`, but hands stdout to `onStdout` as it arrives (agents run for minutes). */
export function stream(bin: string, args: string[], onStdout: ((chunk: string) => void) | undefined, opts: Opts = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], signal: opts.signal, killSignal: "SIGKILL" });
    const stdout = new OutputTail(opts.maxOutput);
    const stderr = new OutputTail(opts.maxOutput);
    const decoder = new StringDecoder("utf8");
    // First: without room for another process the child has no streams, and the rest of this throws.
    child.on("error", (err) => {
      const r = execResult(1, stdout, stderr);
      resolve({ ...r, stderr: r.stderr || err.message });
    });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : undefined;
    child.stdout.on("data", (d: Buffer) => {
      stdout.push(d);
      const text = onStdout && decoder.write(d);
      if (text) onStdout!(text);
    });
    child.stderr.on("data", (d: Buffer) => stderr.push(d));
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = onStdout && decoder.end();
      if (text) onStdout!(text);
      resolve(execResult(code ?? 1, stdout, stderr));
    });
    // A command may end without reading its input. That is its own business: its exit code says whether it failed.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin ?? "");
  });
}
