import type { Sandbox, SandboxProcess, SpawnOptions } from "@gustwork/core";
import ssh2 from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { deriveHostKey, hashAttachToken, looksLikeAttachToken, newAttachToken, SshGateway, StreamRedactor, TerminalGateway, type AttachGrant } from "../src/index";

describe("attach tokens", () => {
  it("are unguessable, hex, and stored only as a hash", () => {
    const a = newAttachToken();
    expect(looksLikeAttachToken(a.token)).toBe(true);
    expect(a.hash).toBe(hashAttachToken(a.token));
    expect(a.hash).not.toContain(a.token);
    expect(newAttachToken().token).not.toBe(a.token);
    expect(looksLikeAttachToken("root")).toBe(false);
  });
});

describe("StreamRedactor", () => {
  const secret = "sk-test-0123456789";
  it("masks a secret inside one chunk", () => {
    const r = new StreamRedactor([secret]);
    expect(r.push(`KEY=${secret}\r\n`)).toBe("KEY=[REDACTED]\r\n");
  });

  it("masks a secret split across chunks, whatever the split", () => {
    for (let i = 1; i < secret.length; i++) {
      const r = new StreamRedactor([secret]);
      const out = r.push(`a ${secret.slice(0, i)}`) + r.push(`${secret.slice(i)} b`) + r.flush();
      expect(out).toBe("a [REDACTED] b");
    }
  });

  it("does not hold back ordinary output", () => {
    const r = new StreamRedactor([secret]);
    expect(r.push("$ ld")).toBe("$ ld");
    // Only the part that could still become the secret waits.
    expect(r.push(" sk-")).toBe(" ");
    expect(r.push("ip\n")).toBe("sk-ip\n");
  });

  it("releases a held tail on flush and ignores values too short to be secrets", () => {
    const r = new StreamRedactor([secret, "abc"]);
    expect(r.push("abc sk-te")).toBe("abc ");
    expect(r.flush()).toBe("sk-te");
  });
});

describe("deriveHostKey", () => {
  it("is stable for one secret, different for another, and a key ssh2 accepts", () => {
    const a = deriveHostKey(Buffer.alloc(32, 1));
    expect(deriveHostKey(Buffer.alloc(32, 1))).toEqual(a);
    expect(deriveHostKey(Buffer.alloc(32, 2)).publicKey).not.toBe(a.publicKey);
    const parsed = ssh2.utils.parseKey(a.privateKey);
    if (parsed instanceof Error) throw parsed;
    expect(parsed.type).toBe("ssh-ed25519");
    expect(`ssh-ed25519 ${parsed.getPublicSSH().toString("base64")}`).toBe(a.publicKey);
    expect(a.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });
});

/** A sandbox whose processes echo their input and report how they were started. */
function fakeSandbox() {
  const spawned: { cmd: string[]; opts: SpawnOptions; killed: boolean; resized: [number, number][] }[] = [];
  const sandbox: Sandbox = {
    id: "sb",
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readFile: async () => "",
    writeFile: async () => {},
    destroy: async () => {},
    async spawn(cmd, opts = {}) {
      const rec = { cmd, opts, killed: false, resized: [] as [number, number][] };
      spawned.push(rec);
      let data: (c: Uint8Array) => void = () => {};
      let exit: (code: number) => void = () => {};
      const proc: SandboxProcess = {
        write: (d) => {
          const text = Buffer.from(d).toString();
          if (text.includes("exit")) return exit(3);
          data(Buffer.from(`echo:${text}`));
        },
        end: () => exit(0),
        resize: (c, r) => void rec.resized.push([c, r]),
        onData: (fn) => void (data = fn),
        onStderr: () => {},
        onExit: (fn) => void (exit = fn),
        kill: () => void (rec.killed = true),
      };
      return proc;
    },
  };
  return { sandbox, spawned };
}

function gateway(secrets: string[] = []) {
  const f = fakeSandbox();
  const seen: { token: string; via: string }[] = [];
  let released = 0;
  const authorize = async (token: string, via: "terminal" | "ssh"): Promise<AttachGrant | undefined> => {
    seen.push({ token, via });
    if (token !== GOOD) return undefined;
    return { sandbox: f.sandbox, cwd: "/workspace/repo", env: { GIT_AUTHOR_NAME: "Max" }, secrets, release: () => void released++ };
  };
  return { ...f, seen, authorize, released: () => released };
}

const PRINTED = 48 * 1024 * 1024;
/** The same gateway, with a process that prints PRINTED bytes as fast as they are taken, and waits while it is paused. */
function printing() {
  const g = gateway();
  const state = { printed: 0, paused: false };
  g.sandbox.spawn = async () => {
    let data: (c: Uint8Array) => void = () => {};
    let exit: (code: number) => void = () => {};
    const chunk = Buffer.alloc(64 * 1024, "x");
    const print = () => {
      while (!state.paused && state.printed < PRINTED) {
        state.printed += chunk.length;
        data(chunk);
      }
      if (!state.paused) exit(0);
    };
    setTimeout(print, 20);
    return {
      write: () => {},
      end: () => {},
      resize: () => {},
      onData: (fn) => void (data = fn),
      onStderr: () => {},
      onExit: (fn) => void (exit = fn),
      pause: () => void (state.paused = true),
      resume: () => {
        if (state.paused) setImmediate(print);
        state.paused = false;
      },
      kill: () => {},
    };
  };
  return { ...g, state };
}
/** Someone who stops reading leaves the process waiting, rather than its output in our memory (gustwork#371). */
const held = async (state: { printed: number; paused: boolean }) => {
  await until(() => state.paused);
  await new Promise((r) => setTimeout(r, 200));
  expect(state.printed).toBeLessThan(PRINTED / 2);
};

const GOOD = "a".repeat(40);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};

describe("TerminalGateway", () => {
  it("makes a shell wait for a browser that reads more slowly than it prints", async () => {
    const g = printing();
    const c = await connect(g);
    let received = 0;
    c.ws.on("message", (d: Buffer, binary) => void (binary && (received += d.length)));
    c.ws.once("message", () => c.ws.pause());
    c.send({ type: "auth", token: GOOD, cols: 80, rows: 24 });
    await held(g.state);
    c.ws.resume();
    await until(() => c.control.some((m) => m.type === "exit"));
    expect(received).toBe(PRINTED);
  });

  async function connect(g: ReturnType<typeof gateway>, authTimeoutMs?: number) {
    const server = new TerminalGateway({ authorize: g.authorize, authTimeoutMs });
    cleanup.push(() => server.close());
    const port = await server.listen(0, "127.0.0.1");
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const control: { type: string; message?: string; code?: number }[] = [];
    let output = "";
    let closed = false;
    ws.on("message", (d, binary) => (binary ? (output += String(d)) : control.push(JSON.parse(String(d)))));
    ws.on("close", () => (closed = true));
    await new Promise((r) => ws.once("open", r));
    return { ws, control, output: () => output, closed: () => closed, send: (m: object) => ws.send(JSON.stringify(m)) };
  }

  it("opens a shell with a pty in the sandbox, relays both ways and masks secrets", async () => {
    const g = gateway(["sk-test-0123456789"]);
    const c = await connect(g);
    c.send({ type: "auth", token: GOOD, cols: 120, rows: 40 });
    await until(() => c.control.some((m) => m.type === "ready"));
    expect(g.spawned[0]!.opts).toEqual({ cwd: "/workspace/repo", env: { GIT_AUTHOR_NAME: "Max" }, pty: { cols: 120, rows: 40 } });
    expect(g.seen).toEqual([{ token: GOOD, via: "terminal" }]);

    c.send({ type: "input", data: "cat key: sk-test-0123456789" });
    await until(() => c.output().includes("[REDACTED]"));
    expect(c.output()).toBe("echo:cat key: [REDACTED]");
    c.send({ type: "resize", cols: 90, rows: 20 });
    await until(() => g.spawned[0]!.resized.length === 1);
    expect(g.spawned[0]!.resized).toEqual([[90, 20]]);

    c.send({ type: "input", data: "exit" });
    await until(() => c.closed());
    expect(c.control.at(-1)).toEqual({ type: "exit", code: 3 });
    expect(g.released()).toBe(1);
  });

  it("refuses an unknown credential without starting anything", async () => {
    const g = gateway();
    const c = await connect(g);
    c.send({ type: "auth", token: "b".repeat(40) });
    await until(() => c.closed());
    expect(c.control[0]!.type).toBe("error");
    expect(g.spawned).toEqual([]);
  });

  it("ignores input before the credential and closes if none arrives", async () => {
    const g = gateway();
    const c = await connect(g, 30);
    c.send({ type: "input", data: "rm -rf /" });
    await until(() => c.closed());
    expect(g.spawned).toEqual([]);
    expect(g.seen).toEqual([]);
  });

  it("stops the shell when the browser goes away", async () => {
    const g = gateway();
    const c = await connect(g);
    c.send({ type: "auth", token: GOOD });
    await until(() => c.control.some((m) => m.type === "ready"));
    c.ws.terminate();
    await until(() => g.spawned[0]!.killed && g.released() === 1);
  });
});

describe("SshGateway", () => {
  const hostKey = deriveHostKey(Buffer.alloc(32, 7));

  async function connect(g: ReturnType<typeof gateway>, username: string) {
    const server = new SshGateway({ hostKey: hostKey.privateKey, authorize: g.authorize });
    cleanup.push(() => server.close());
    const port = await server.listen(0, "127.0.0.1");
    const client = new ssh2.Client();
    cleanup.push(async () => client.end());
    let seenHostKey = "";
    const ready = new Promise<Error | null>((resolve) => {
      client.on("ready", () => resolve(null));
      client.on("error", resolve);
    });
    client.connect({ host: "127.0.0.1", port, username, hostVerifier: (key: Buffer) => ((seenHostKey = key.toString("base64")), true) });
    return { client, error: await ready, hostKey: () => seenHostKey };
  }

  it("accepts a valid token as the user name and runs commands in the sandbox", async () => {
    const g = gateway();
    const c = await connect(g, GOOD);
    expect(c.error).toBeNull();
    expect(hostKey.publicKey).toBe(`ssh-ed25519 ${c.hostKey()}`);
    const out = await new Promise<{ text: string; code: number }>((resolve, reject) => {
      c.client.exec("git status", (err, ch) => {
        if (err) return reject(err);
        let text = "";
        ch.on("data", (d: Buffer) => (text += d));
        ch.on("exit", (code: number) => resolve({ text, code }));
        ch.end("hello");
      });
    });
    expect(out).toEqual({ text: "echo:hello", code: 0 });
    expect(g.spawned[0]!.cmd.at(-1)).toBe("git status");
    expect(g.spawned[0]!.opts).toEqual({ cwd: "/workspace/repo", env: { GIT_AUTHOR_NAME: "Max" }, pty: undefined });
    c.client.end();
    await until(() => g.released() === 1);
  });

  it("gives an interactive shell a pty and follows window changes", async () => {
    const g = gateway();
    const c = await connect(g, GOOD);
    const ch = await new Promise<ssh2.ClientChannel>((resolve, reject) => c.client.shell({ cols: 100, rows: 30, term: "xterm" }, (err, s) => (err ? reject(err) : resolve(s))));
    let text = "";
    ch.on("data", (d: Buffer) => (text += d));
    ch.write("ls\n");
    await until(() => text === "echo:ls\n");
    expect(g.spawned[0]!.opts.pty).toMatchObject({ cols: 100, rows: 30, term: "xterm" });
    ch.setWindow(50, 132, 0, 0);
    await until(() => g.spawned[0]!.resized.length === 1);
    expect(g.spawned[0]!.resized[0]).toEqual([132, 50]);
  });

  it("makes a command and a forwarded port wait for a client that reads more slowly than they print", async () => {
    for (const open of [
      (client: ssh2.Client, done: ssh2.ClientCallback) => void client.exec("cat big.log", done),
      (client: ssh2.Client, done: ssh2.ClientCallback) => void client.forwardOut("127.0.0.1", 0, "127.0.0.1", 8080, done),
    ]) {
      const g = printing();
      const c = await connect(g, GOOD);
      const ch = await new Promise<ssh2.ClientChannel>((resolve, reject) => open(c.client, (err, s) => (err ? reject(err) : resolve(s))));
      await held(g.state);
      let received = 0;
      ch.on("data", (d: Buffer) => void (received += d.length));
      await new Promise((r) => ch.once("close", r));
      expect(received).toBe(PRINTED);
    }
  });

  it("refuses anything that is not a live token", async () => {
    const g = gateway();
    expect((await connect(g, "root")).error?.message).toMatch(/authentication/i);
    expect((await connect(g, "b".repeat(40))).error?.message).toMatch(/authentication/i);
    // "root" never reaches the lookup at all.
    expect(g.seen).toEqual([{ token: "b".repeat(40), via: "ssh" }]);
    expect(g.spawned).toEqual([]);
  });

  it("forwards ports only to the sandbox's own loopback", async () => {
    const g = gateway();
    const c = await connect(g, GOOD);
    const forward = (host: string) => new Promise<Error | undefined>((resolve) => c.client.forwardOut("127.0.0.1", 0, host, 8080, (err, ch) => (ch?.end(), resolve(err))));
    expect(await forward("10.0.0.5")).toBeInstanceOf(Error);
    expect(await forward("127.0.0.1")).toBeUndefined();
    expect(g.spawned).toHaveLength(1);
    expect(g.spawned[0]!.cmd.slice(-2)).toEqual(["127.0.0.1", "8080"]);
  });
});
