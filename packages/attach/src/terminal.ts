import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { SandboxProcess } from "@gustwork/core";
import { WebSocketServer, type WebSocket } from "ws";
import { LOGIN_SHELL, type AttachGrant, type Authorize } from "./grant";
import { StreamRedactor } from "./redact";

/** How many bytes of output may wait for a browser before the shell has to: a few seconds' worth on a slow line. */
const MAX_UNSENT = 1024 * 1024;

/**
 * The browser terminal's server side: a WebSocket that carries one shell in one sandbox.
 *
 *   browser → { type: "auth", token, cols, rows }      first message, within 10 seconds
 *   server  → { type: "ready" } | { type: "error", message }
 *   browser → { type: "input", data } | { type: "resize", cols, rows }
 *   server  → binary frames of terminal output, then { type: "exit", code }
 *
 * The token travels in a message rather than the URL so it stays out of access logs.
 */
export class TerminalGateway {
  private http: Server;
  private wss: WebSocketServer;

  constructor(private opts: { authorize: Authorize; authTimeoutMs?: number }) {
    this.http = createServer((_req, res) => void res.writeHead(426, { "content-type": "text/plain" }).end("This is the Gustwork terminal gateway. Connect with a WebSocket.\n"));
    this.wss = new WebSocketServer({ server: this.http, maxPayload: 1024 * 1024 });
    this.wss.on("connection", (ws, req) => this.serve(ws, req.socket.remoteAddress ?? ""));
  }

  listen(port: number, host?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(port, host, () => resolve((this.http.address() as AddressInfo).port));
    });
  }

  async close() {
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise((r) => this.http.close(r));
  }

  private serve(ws: WebSocket, ip: string) {
    const send = (msg: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    const fail = (message: string) => {
      send({ type: "error", message });
      ws.close();
    };
    let state: "new" | "starting" | "open" = "new";
    let proc: SandboxProcess | undefined;
    let grant: AttachGrant | undefined;
    const authTimer = setTimeout(() => fail("No credential was sent."), this.opts.authTimeoutMs ?? 10_000);
    const alive = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 30_000);

    ws.on("error", () => {});
    ws.on("close", () => {
      clearTimeout(authTimer);
      clearInterval(alive);
      proc?.kill();
      grant?.release();
      grant = undefined;
    });

    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let msg: { type?: unknown; token?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      const size = () => ({ cols: clamp(msg.cols, 80, 500), rows: clamp(msg.rows, 24, 300) });
      if (state === "new") {
        if (msg.type !== "auth" || typeof msg.token !== "string") return fail("Expected a credential first.");
        state = "starting";
        clearTimeout(authTimer);
        void this.start(ws, msg.token, ip, size()).then(
          (started) => {
            if (!started) return fail("This terminal link has expired or was already used. Reload the page.");
            if (ws.readyState !== ws.OPEN) return started.proc.kill(), started.grant.release();
            ({ proc, grant } = started);
            state = "open";
            send({ type: "ready" });
          },
          (err) => fail(`Couldn't start a shell in the sandbox: ${err instanceof Error ? err.message : String(err)}`),
        );
      } else if (state === "open" && proc) {
        if (msg.type === "input" && typeof msg.data === "string") proc.write(msg.data);
        if (msg.type === "resize") proc.resize(size().cols, size().rows);
      }
    });
  }

  private async start(ws: WebSocket, token: string, ip: string, size: { cols: number; rows: number }) {
    const grant = await this.opts.authorize(token, "terminal", { ip });
    if (!grant) return undefined;
    let proc: SandboxProcess;
    try {
      if (!grant.sandbox.spawn) throw new Error("this kind of sandbox has no terminal");
      proc = await grant.sandbox.spawn(LOGIN_SHELL, { cwd: grant.cwd, env: grant.env, pty: size });
    } catch (err) {
      grant.release();
      throw err;
    }
    const redactor = new StreamRedactor(grant.secrets);
    const decoder = new StringDecoder("utf8");
    let flush: NodeJS.Timeout | undefined;
    const out = (text: string) => {
      if (!text || ws.readyState !== ws.OPEN) return;
      ws.send(Buffer.from(text, "utf8"), { binary: true }, () => ws.bufferedAmount <= MAX_UNSENT / 2 && proc.resume?.());
      // A shell can print far faster than a browser takes it in. It waits then, as it does for any terminal.
      if (ws.bufferedAmount > MAX_UNSENT) proc.pause?.();
    };
    proc.onData((chunk) => {
      out(redactor.push(decoder.write(Buffer.from(chunk))));
      clearTimeout(flush);
      flush = setTimeout(() => out(redactor.flush()), 100);
    });
    grant.revoked?.addEventListener(
      "abort",
      () => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message: "This terminal was closed: the sandbox was handed back or removed, or your access was revoked." }));
        ws.close();
      },
      { once: true },
    );
    proc.onExit((code) => {
      clearTimeout(flush);
      out(redactor.flush());
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "exit", code }));
      ws.close();
    });
    return { proc, grant };
  }
}

function clamp(v: unknown, fallback: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(Math.max(n, 2), max);
}
