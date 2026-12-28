import type { AddressInfo } from "node:net";
import type { Writable } from "node:stream";
import type { SandboxProcess } from "@gustwork/core";
import ssh2, { type Connection, type ServerChannel } from "ssh2";
import { LOGIN_SHELL, shellCommand, type AttachGrant, type Authorize } from "./grant";
import { looksLikeAttachToken } from "./token";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

/** Connects stdin/stdout to a TCP port inside the sandbox. Editors reach their remote server this way. */
const TCP_BRIDGE = [
  "sh",
  "-c",
  `if command -v node >/dev/null 2>&1; then exec node -e 'const s=require("net").connect(+process.argv[2],process.argv[1]);process.stdin.pipe(s).pipe(process.stdout);s.on("error",()=>process.exit(1));s.on("close",()=>process.exit(0))' "$1" "$2"; ` +
    `else exec bash -c 'exec 3<>"/dev/tcp/$0/$1" || exit 1; cat <&3 & cat >&3; kill $! 2>/dev/null' "$1" "$2"; fi`,
  "sh",
];

/** Passes output on as fast as the client takes it: a process that prints faster waits, or it would fill the worker's memory. */
const passTo = (to: Writable, proc: SandboxProcess) => (chunk: Uint8Array) => {
  if (to.write(chunk)) return;
  proc.pause?.();
  to.once("drain", () => proc.resume?.());
};

/**
 * An SSH server that puts each connection in one sandbox. Sandboxes run no sshd
 * and are not reachable from outside: every shell, command and forwarded port is
 * an `exec` in the container, started by the worker.
 *
 * The credential is the SSH user name: a short-lived token from the web app
 * (`ssh -p 2222 <token>@worker`). No keys to install, and nothing to revoke later.
 * Supported: shells, commands and local port forwarding to the sandbox's own
 * loopback (what `ssh`, VS Code and Cursor need). Not supported: SFTP, agent and
 * X11 forwarding, remote forwarding.
 */
export class SshGateway {
  private server: ssh2.Server;
  private clients = new Set<Connection>();

  constructor(private opts: { hostKey: string; authorize: Authorize }) {
    this.server = new ssh2.Server({ hostKeys: [opts.hostKey], ident: "Gustwork" }, (client, info) => this.serve(client, info.ip));
    this.server.on("error", (err: Error) => console.error("[ssh]", err.message));
  }

  listen(port: number, host?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host ?? "0.0.0.0", () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  close(): Promise<void> {
    for (const c of this.clients) c.end();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private serve(client: Connection, ip: string) {
    let pending: Promise<AttachGrant | undefined> | undefined;
    let grant: AttachGrant | undefined;
    const procs = new Set<SandboxProcess>();
    let closed = false;

    this.clients.add(client);
    client.on("error", () => {});
    client.on("close", () => {
      this.clients.delete(client);
      closed = true;
      for (const p of procs) p.kill();
      grant?.release();
      grant = undefined;
    });

    client.on("authentication", (ctx) => {
      // One lookup per connection, however many methods the client tries.
      pending ??= looksLikeAttachToken(ctx.username) ? this.opts.authorize(ctx.username, "ssh", { ip }).catch(() => undefined) : Promise.resolve(undefined);
      void pending.then((g) => {
        if (!g) return ctx.reject();
        if (closed) return grant ? undefined : g.release();
        grant = g;
        ctx.accept();
        // Revoked (the person was deprovisioned): the connection ends, with every shell on it.
        g.revoked?.addEventListener("abort", () => client.end(), { once: true });
      });
    });

    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        let pty: { cols: number; rows: number; term?: string } | undefined;
        let proc: SandboxProcess | undefined;

        const start = (channel: ServerChannel, cmd: string[]) => {
          const g = grant;
          if (!g?.sandbox.spawn) {
            channel.stderr.write("This sandbox has no shell access.\r\n");
            channel.exit(1);
            return channel.end();
          }
          g.sandbox.spawn(cmd, { cwd: g.cwd, env: g.env, pty }).then(
            (p) => {
              proc = p;
              procs.add(p);
              p.onData(passTo(channel, p));
              p.onStderr(passTo(channel.stderr, p));
              p.onExit((code) => {
                procs.delete(p);
                channel.exit(code);
                channel.end();
              });
              channel.on("data", (d: Buffer) => p.write(d));
              channel.on("end", () => p.end());
              channel.on("close", () => procs.has(p) && p.kill());
            },
            (err) => {
              channel.stderr.write(`Couldn't start a process in the sandbox: ${err instanceof Error ? err.message : String(err)}\r\n`);
              channel.exit(1);
              channel.end();
            },
          );
        };

        session.on("pty", (ok, _no, info) => {
          pty = { cols: info.cols || 80, rows: info.rows || 24, term: info.term };
          ok?.();
        });
        session.on("window-change", (ok, _no, info) => {
          proc?.resize(info.cols, info.rows);
          ok?.();
        });
        // The sandbox decides its own environment; a client must not set, say, LD_PRELOAD or a proxy.
        session.on("env", (_ok, no) => void no?.());
        session.on("shell", (ok) => start(ok(), LOGIN_SHELL));
        session.on("exec", (ok, _no, info) => start(ok(), shellCommand(info.command)));
        session.on("sftp", (_ok, no) => void no?.());
        session.on("subsystem", (_ok, no) => void no?.());
      });

      client.on("tcpip", (accept, reject, info) => {
        const g = grant;
        if (!g?.sandbox.spawn || !LOOPBACK.has(info.destIP)) return reject();
        g.sandbox.spawn([...TCP_BRIDGE, info.destIP === "::1" ? "::1" : "127.0.0.1", String(info.destPort)]).then(
          (p) => {
            const channel = accept();
            procs.add(p);
            p.onData(passTo(channel, p));
            p.onExit(() => {
              procs.delete(p);
              channel.end();
            });
            channel.on("data", (d: Buffer) => p.write(d));
            channel.on("end", () => p.end());
            channel.on("close", () => procs.has(p) && p.kill());
            channel.on("error", () => {});
          },
          () => reject(),
        );
      });

      client.on("request", (_accept, reject) => void reject?.());
    });
  }
}
