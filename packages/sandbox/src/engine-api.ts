import { request, type RequestOptions } from "node:http";
import type { Duplex } from "node:stream";
import { run } from "./exec";

/**
 * The few Docker Engine API calls the CLI cannot do without a local terminal:
 * an `exec` with a pty whose size can change. Everything else uses the CLI.
 */

export type DockerEndpoint = { socketPath: string } | { host: string; port: number };

/** Where the Docker daemon listens: DOCKER_HOST, else the CLI's current context, else the default socket. */
export async function dockerEndpoint(bin = "docker", env: NodeJS.ProcessEnv = process.env): Promise<DockerEndpoint> {
  let host = env.DOCKER_HOST;
  if (!host) {
    const r = await run(bin, ["context", "inspect", "-f", "{{.Endpoints.docker.Host}}"]);
    if (r.exitCode === 0) host = r.stdout.trim();
  }
  return parseDockerHost(host || "unix:///var/run/docker.sock");
}

export function parseDockerHost(host: string): DockerEndpoint {
  if (host.startsWith("unix://")) return { socketPath: host.slice("unix://".length) };
  const tcp = /^(?:tcp|http):\/\/([^:/]+)(?::(\d+))?/.exec(host);
  if (tcp) return { host: tcp[1]!, port: Number(tcp[2] ?? 2375) };
  throw new Error(`A terminal needs the Docker daemon on a unix socket or plain TCP; DOCKER_HOST is "${host}".`);
}

function call(endpoint: DockerEndpoint, method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const opts: RequestOptions = { ...endpoint, method, path, headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {} };
    const req = request(opts, (res) => {
      let out = "";
      res.setEncoding("utf8").on("data", (d: string) => (out += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

export interface PtyExec {
  /** The terminal, both ways. */
  stream: Duplex;
  resize(cols: number, rows: number): Promise<void>;
  /** The exit code once the stream has ended. */
  exitCode(): Promise<number>;
}

/** `docker exec -it`, without needing a terminal on our side. */
export async function execWithPty(
  endpoint: DockerEndpoint,
  container: string,
  cmd: string[],
  opts: { env?: Record<string, string>; cwd?: string; cols: number; rows: number },
): Promise<PtyExec> {
  const created = await call(endpoint, "POST", `/containers/${container}/exec`, {
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    Cmd: cmd,
    Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
    WorkingDir: opts.cwd,
    ConsoleSize: [opts.rows, opts.cols],
  });
  if (created.status !== 201) throw new Error(`docker exec create failed (${created.status}): ${created.body.trim()}`);
  const id = (JSON.parse(created.body) as { Id: string }).Id;

  const stream = await new Promise<Duplex>((resolve, reject) => {
    const payload = JSON.stringify({ Detach: false, Tty: true, ConsoleSize: [opts.rows, opts.cols] });
    const req = request({
      ...endpoint,
      method: "POST",
      path: `/exec/${id}/start`,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), connection: "Upgrade", upgrade: "tcp" },
    });
    req.on("upgrade", (_res, socket, head) => {
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.on("response", (res) => {
      let out = "";
      res.setEncoding("utf8").on("data", (d: string) => (out += d));
      res.on("end", () => reject(new Error(`docker exec start failed (${res.statusCode}): ${out.trim()}`)));
    });
    req.on("error", reject);
    req.end(payload);
  });

  return {
    stream,
    resize: async (cols, rows) => void (await call(endpoint, "POST", `/exec/${id}/resize?h=${rows}&w=${cols}`).catch(() => {})),
    exitCode: async () => {
      const r = await call(endpoint, "GET", `/exec/${id}/json`).catch(() => undefined);
      const code = r?.status === 200 ? (JSON.parse(r.body) as { ExitCode: number | null }).ExitCode : null;
      return code ?? 1;
    },
  };
}
