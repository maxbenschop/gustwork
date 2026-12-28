import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import WebSocket from "ws";
import { parse } from "yaml";

/**
 * The few Kubernetes API calls sandboxes need: JSON requests and `exec` over a
 * WebSocket. Small on purpose: in a cluster it uses the pod's ServiceAccount,
 * outside one a kubeconfig (client certificates, tokens and exec plugins).
 */

export interface KubeConnection {
  /** e.g. "https://10.96.0.1:443" */
  server: string;
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  insecureSkipTlsVerify?: boolean;
  /** Asked for every request: ServiceAccount tokens rotate, exec plugins expire. */
  token?: () => Promise<string | undefined>;
  /** The namespace this process runs in (in-cluster) or the context's default. */
  namespace?: string;
  /** For log lines: "in-cluster" or the kubeconfig context. */
  source: string;
}

const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";

/** In a pod: its ServiceAccount. Otherwise: GUSTWORK_K8S_KUBECONFIG, KUBECONFIG or ~/.kube/config. */
export function loadKubeConnection(env: NodeJS.ProcessEnv = process.env, serviceAccountDir = SERVICE_ACCOUNT): KubeConnection {
  const explicit = env.GUSTWORK_K8S_KUBECONFIG || env.KUBECONFIG?.split(":")[0];
  if (!explicit && env.KUBERNETES_SERVICE_HOST && existsSync(`${serviceAccountDir}/token`)) {
    const host = env.KUBERNETES_SERVICE_HOST;
    return {
      server: `https://${host.includes(":") ? `[${host}]` : host}:${env.KUBERNETES_SERVICE_PORT ?? "443"}`,
      ca: readFileSync(`${serviceAccountDir}/ca.crt`),
      token: async () => readFileSync(`${serviceAccountDir}/token`, "utf8").trim(),
      namespace: readFileSync(`${serviceAccountDir}/namespace`, "utf8").trim(),
      source: "in-cluster",
    };
  }
  const path = explicit || resolve(homedir(), ".kube/config");
  if (!existsSync(path)) throw new Error(`No Kubernetes credentials: not running in a pod, and no kubeconfig at ${path}. Set GUSTWORK_K8S_KUBECONFIG.`);
  return parseKubeconfig(readFileSync(path, "utf8"), { dir: dirname(path), context: env.GUSTWORK_K8S_CONTEXT || undefined });
}

interface Named<T> {
  name: string;
  [key: string]: T | string;
}

interface ExecPlugin {
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
}

export function parseKubeconfig(text: string, opts: { dir?: string; context?: string } = {}): KubeConnection {
  const doc = parse(text) as { "current-context"?: string; contexts?: Named<unknown>[]; clusters?: Named<unknown>[]; users?: Named<unknown>[] };
  const contextName = opts.context ?? doc["current-context"];
  const context = doc.contexts?.find((c) => c.name === contextName)?.context as { cluster: string; user?: string; namespace?: string } | undefined;
  if (!context) throw new Error(`kubeconfig has no context "${contextName ?? ""}". Set GUSTWORK_K8S_CONTEXT.`);
  const cluster = doc.clusters?.find((c) => c.name === context.cluster)?.cluster as Record<string, string | boolean> | undefined;
  if (!cluster?.server) throw new Error(`kubeconfig context "${contextName}" names a cluster without a server`);
  const user = (doc.users?.find((u) => u.name === context.user)?.user ?? {}) as Record<string, unknown>;

  const file = (p: unknown) => (typeof p === "string" ? readFileSync(resolve(opts.dir ?? ".", p)) : undefined);
  const data = (d: unknown) => (typeof d === "string" ? Buffer.from(d, "base64") : undefined);
  const conn: KubeConnection = {
    server: String(cluster.server).replace(/\/+$/, ""),
    ca: data(cluster["certificate-authority-data"]) ?? file(cluster["certificate-authority"]),
    insecureSkipTlsVerify: cluster["insecure-skip-tls-verify"] === true,
    cert: data(user["client-certificate-data"]) ?? file(user["client-certificate"]),
    key: data(user["client-key-data"]) ?? file(user["client-key"]),
    namespace: context.namespace,
    source: `kubeconfig context ${contextName}`,
  };
  if (typeof user.token === "string") {
    const token = user.token;
    conn.token = async () => token;
  } else if (typeof user.tokenFile === "string") {
    const tokenFile = resolve(opts.dir ?? ".", user.tokenFile);
    conn.token = async () => readFileSync(tokenFile, "utf8").trim();
  } else if (user.exec) {
    conn.token = execPluginToken(user.exec as ExecPlugin, conn);
  }
  return conn;
}

/** A kubeconfig `exec` credential plugin (EKS, GKE, AKS): run it, cache what it prints until it expires. */
function execPluginToken(plugin: ExecPlugin, conn: KubeConnection): () => Promise<string | undefined> {
  let cached: { token?: string; expires: number } | undefined;
  return async () => {
    if (cached && Date.now() < cached.expires - 60_000) return cached.token;
    const env = { ...process.env, ...Object.fromEntries((plugin.env ?? []).map((e) => [e.name, e.value])) };
    const out = await new Promise<string>((done, fail) =>
      execFile(plugin.command, plugin.args ?? [], { env, encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
        err ? fail(new Error(`kubeconfig credential plugin ${plugin.command} failed: ${stderr || err.message}`)) : done(stdout),
      ),
    );
    const status = (JSON.parse(out) as { status?: { token?: string; expirationTimestamp?: string; clientCertificateData?: string; clientKeyData?: string } }).status ?? {};
    if (status.clientCertificateData && status.clientKeyData) {
      conn.cert = Buffer.from(status.clientCertificateData);
      conn.key = Buffer.from(status.clientKeyData);
    }
    cached = { token: status.token, expires: status.expirationTimestamp ? Date.parse(status.expirationTimestamp) : Date.now() + 10 * 60_000 };
    return cached.token;
  };
}

export class KubeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ExecOptions {
  container?: string;
  stdin?: boolean;
  tty?: { cols: number; rows: number };
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

/** A command running in a pod. */
export interface KubeExec {
  write(data: Uint8Array | string): void;
  /** Closes the command's stdin. Needs the v5 exec protocol (Kubernetes 1.30+); a no-op before that. */
  end(): void;
  resize(cols: number, rows: number): void;
  /** Stop reading output until `resume`, for consumers slower than the network. */
  pause(): void;
  resume(): void;
  /** Drops the connection. The command keeps running: stop it inside the pod first. */
  close(): void;
  /** The exit code. Rejects when the command could not be started or the connection was lost. */
  done: Promise<number>;
}

export interface Kube {
  readonly connection: KubeConnection;
  request<T = unknown>(method: string, path: string, body?: unknown, opts?: { contentType?: string; allow?: number[] }): Promise<{ status: number; body: T }>;
  exec(namespace: string, pod: string, command: string[], opts?: ExecOptions): KubeExec;
}

const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;
const STATUS = 3;
const RESIZE = 4;
const CLOSE = 255;

export class KubeClient implements Kube {
  constructor(readonly connection: KubeConnection) {}

  private tls() {
    const c = this.connection;
    return { ca: c.ca, cert: c.cert, key: c.key, rejectUnauthorized: !c.insecureSkipTlsVerify };
  }

  private async headers(extra: Record<string, string> = {}) {
    // The token first: an exec plugin may fill in a client certificate as it runs.
    const token = await this.connection.token?.();
    return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra };
  }

  /** Resolves for any status in `allow` (default: 2xx only) and throws a KubeError otherwise. */
  async request<T = unknown>(method: string, path: string, body?: unknown, opts: { contentType?: string; allow?: number[] } = {}): Promise<{ status: number; body: T }> {
    const url = new URL(this.connection.server + path);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = await this.headers({
      accept: "application/json",
      ...(payload ? { "content-type": opts.contentType ?? "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
    });
    const { status, text } = await new Promise<{ status: number; text: string }>((done, fail) => {
      const send = url.protocol === "http:" ? httpRequest : httpsRequest;
      const req = send(url, { method, headers, ...this.tls() }, (res) => {
        let out = "";
        res.setEncoding("utf8").on("data", (d: string) => (out += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, text: out }));
        res.on("error", fail);
      });
      req.setTimeout(60_000, () => req.destroy(new Error(`Kubernetes API ${method} ${path} timed out`)));
      req.on("error", fail);
      req.end(payload);
    });
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON (a proxy's error page): keep the text.
    }
    if ((status < 200 || status >= 300) && !opts.allow?.includes(status)) {
      const message = (parsed as { message?: string } | undefined)?.message ?? text.slice(0, 500);
      throw new KubeError(status, `Kubernetes API ${method} ${path}: ${status} ${message}`);
    }
    return { status, body: parsed as T };
  }

  exec(namespace: string, pod: string, command: string[], opts: ExecOptions = {}): KubeExec {
    const query = new URLSearchParams();
    for (const c of command) query.append("command", c);
    query.set("container", opts.container ?? "sandbox");
    query.set("stdout", "true");
    // With a terminal there is one stream: the API refuses stderr alongside it.
    query.set("stderr", String(!opts.tty));
    query.set("stdin", String(Boolean(opts.stdin)));
    query.set("tty", String(Boolean(opts.tty)));
    const url = `${this.connection.server.replace(/^http/, "ws")}/api/v1/namespaces/${namespace}/pods/${pod}/exec?${query}`;

    let ws: WebSocket | undefined;
    let closed = false;
    let paused = false;
    const pending: Buffer[] = [];
    const frame = (channel: number, data: Uint8Array | string) => Buffer.concat([Buffer.from([channel]), typeof data === "string" ? Buffer.from(data) : data]);
    const send = (buf: Buffer) => {
      if (closed) return;
      if (ws?.readyState === WebSocket.OPEN) ws.send(buf);
      else pending.push(buf);
    };

    const done = (async () => {
      const headers = await this.headers();
      return new Promise<number>((resolve, reject) => {
        if (closed) return reject(new Error("exec closed before it started"));
        const socket = new WebSocket(url, ["v5.channel.k8s.io", "v4.channel.k8s.io"], { headers, ...this.tls(), perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
        ws = socket;
        if (paused) socket.pause();
        let status: number | Error | undefined;
        socket.on("open", () => {
          for (const buf of pending.splice(0)) {
            // Half-closing stdin only exists from v5 on.
            if (buf[0] === CLOSE && socket.protocol !== "v5.channel.k8s.io") continue;
            socket.send(buf);
          }
        });
        socket.on("message", (raw: Buffer) => {
          if (raw.length < 1) return;
          const data = raw.subarray(1);
          if (raw[0] === STDOUT) data.length && opts.onStdout?.(data);
          else if (raw[0] === STDERR) data.length && opts.onStderr?.(data);
          else if (raw[0] === STATUS) status = parseStatus(data.toString("utf8"));
        });
        socket.on("unexpected-response", (_req, res) => {
          let out = "";
          res.setEncoding("utf8").on("data", (d: string) => (out += d));
          res.on("end", () => {
            let message = out.slice(0, 500);
            try {
              message = (JSON.parse(out) as { message?: string }).message ?? message;
            } catch {
              // keep the text
            }
            reject(new KubeError(res.statusCode ?? 0, `exec in pod ${pod}: ${res.statusCode} ${message}`));
          });
        });
        socket.on("error", (err) => reject(new Error(`exec in pod ${pod}: ${err.message}`)));
        socket.on("close", () => {
          closed = true;
          if (typeof status === "number") resolve(status);
          else reject(status ?? new Error(`exec in pod ${pod}: the connection closed before the command finished`));
        });
      });
    })();
    // Callers that only await `done` later must not trip Node's unhandled-rejection check in between.
    done.catch(() => {});

    return {
      done,
      write: (data) => send(frame(STDIN, data)),
      end: () => {
        if (ws?.readyState === WebSocket.OPEN && ws.protocol !== "v5.channel.k8s.io") return;
        send(Buffer.from([CLOSE, STDIN]));
      },
      resize: (cols, rows) => send(frame(RESIZE, JSON.stringify({ Width: cols, Height: rows }))),
      pause: () => {
        paused = true;
        ws?.pause();
      },
      resume: () => {
        paused = false;
        ws?.resume();
      },
      close: () => {
        closed = true;
        ws?.terminate();
      },
    };
  }
}

/** The status the API sends when a command ends: success, an exit code, or why it could not run. */
export function parseStatus(text: string): number | Error {
  let status: { status?: string; message?: string; reason?: string; details?: { causes?: { reason?: string; message?: string }[] } };
  try {
    status = JSON.parse(text) as typeof status;
  } catch {
    return new Error(`exec: unreadable status ${text.slice(0, 200)}`);
  }
  if (status.status === "Success") return 0;
  const code = status.details?.causes?.find((c) => c.reason === "ExitCode")?.message;
  if (code !== undefined && Number.isInteger(Number(code))) return Number(code);
  return new Error(`exec: ${status.message ?? status.reason ?? "failed"}`);
}
