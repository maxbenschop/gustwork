import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { snapshotName, targetKey, WarmSandboxes, type Sandbox, type SandboxBackend, type SandboxProvider, type WarmTarget } from "@gustwork/core";
import { EgressProxy, GIT_HOST, GitGateway, JAVA_PROXY_PORT, prepareSandbox, proxyEnv, type BlockedRequest } from "@gustwork/egress";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pushBody, startGitUpstream } from "./git-upstream";

/**
 * The behaviour every SandboxProvider must have, as one vitest suite. Each
 * provider package runs it against the real thing (Docker, a Kubernetes
 * cluster, a KVM host): see docs/sandbox-providers.md.
 */

/**
 * What the suite tests: a started backend. Leave `proxyHost` out when the
 * target has no network lockdown to test (a provider's unit-test stand-in).
 */
export type ConformanceTarget = Omit<SandboxBackend, "proxyHost" | "remove"> & { proxyHost?: string };

export interface ConformanceOptions {
  /**
   * Prepares the provider. `proxyPort` is where the suite's egress proxy
   * listens on this machine; `decoyPort` is another server on this machine
   * that sandboxes must not be able to reach.
   */
  setup(ctx: { proxyPort: number; decoyPort: number }): Promise<ConformanceTarget>;
  /** An image with `sh` and `node`. The provider's default image when left out. */
  image?: string;
  /** Checks this provider is known not to pass yet; say why in its docs. */
  skip?: "sandbox-to-sandbox"[];
  /** Per-test timeout (default two minutes: a first image pull is slow). */
  timeoutMs?: number;
}

const LOCAL_HOST = "conformance.gustwork.internal";

/** GETs argv[2] through the proxy in HTTP_PROXY and prints "<status> <body>". Only needs node. */
const GET = `
const http = require("http");
const p = new URL(process.env.HTTP_PROXY);
const auth = "Basic " + Buffer.from(decodeURIComponent(p.username) + ":" + decodeURIComponent(p.password)).toString("base64");
const req = http.request({ host: p.hostname, port: p.port, path: process.argv[2], headers: { host: new URL(process.argv[2]).host, "proxy-authorization": auth } }, (res) => {
  let body = "";
  res.on("data", (d) => (body += d));
  res.on("end", () => console.log(res.statusCode + " " + body));
});
req.setTimeout(8000, () => { console.log("timeout"); req.destroy(); });
req.on("error", (e) => console.log("error " + e.code));
req.end();
`;

/** Opens a TCP connection to argv[2]:argv[3] and prints "connected", "timeout" or "error <code>". */
const CONNECT = `
const s = require("net").connect(Number(process.argv[3]), process.argv[2]);
s.setTimeout(4000);
s.on("connect", () => { console.log("connected"); s.destroy(); });
s.on("timeout", () => { console.log("timeout"); s.destroy(); });
s.on("error", (e) => console.log("error " + e.code));
`;

/** Prints the sandbox's own IPv4 address on its network, never a loopback one; nothing when it has none. */
const ADDRESS = `
const all = Object.values(require("os").networkInterfaces()).flat();
console.log((all.find((a) => a && a.family === "IPv4" && !a.internal) || {}).address || "");
`;

/**
 * POSTs the base64 push body in $PUSH_BODY to argv[2] through the proxy in HTTP_PROXY, as git's
 * receive-pack request, and prints "<status> <body>" with the body's control bytes made visible.
 */
const PUSH = `
const http = require("http");
const p = new URL(process.env.HTTP_PROXY);
const auth = "Basic " + Buffer.from(decodeURIComponent(p.username) + ":" + decodeURIComponent(p.password)).toString("base64");
const body = Buffer.from(process.env.PUSH_BODY, "base64");
const req = http.request({ method: "POST", host: p.hostname, port: p.port, path: process.argv[2], headers: { host: new URL(process.argv[2]).host, "proxy-authorization": auth, "content-type": "application/x-git-receive-pack-request", "content-length": body.length } }, (res) => {
  const out = [];
  res.on("data", (d) => out.push(d));
  res.on("end", () => console.log(res.statusCode + " " + Buffer.concat(out).toString("latin1").replace(/[\\x00-\\x1f]/g, " ")));
});
req.setTimeout(60000, () => { console.log("timeout"); req.destroy(); });
req.on("error", (e) => console.log("error " + e.code));
req.end(body);
`;

const RESOLVE = `require("dns").lookup(process.argv[2], (e) => console.log(e ? "unresolved" : "resolved"));`;

/**
 * How many `sleep <seconds>` processes run in the sandbox (no `ps` needed). The
 * pattern's bracket keeps it from matching the shells whose command line holds it.
 */
const sleeping = (seconds: number) => {
  const s = String(seconds);
  return `n=0; for p in /proc/[0-9]*; do if tr '\\0' ' ' < "$p/cmdline" 2>/dev/null | grep -q "^sleep ${s.slice(0, -1)}[${s.slice(-1)}]"; then n=$((n+1)); fi; done; echo $n`;
};

async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export function sandboxConformance(name: string, opts: ConformanceOptions) {
  const timeout = opts.timeoutMs ?? 120_000;
  const create = (labels?: Record<string, string>, image = opts.image) => target.provider.create({ image, labels });

  let target: ConformanceTarget;
  let proxy: EgressProxy;
  const git = new GitGateway();
  let decoy: Server;
  let proxyPort = 0;
  let decoyPort = 0;
  /** One sandbox shared by the tests that only run commands in it. */
  let shared: Sandbox;
  const made: Sandbox[] = [];
  const track = (s: Sandbox) => (made.push(s), s);

  const destroyMade = (id: string) => made.find((s) => s.id === id)?.destroy().catch(() => {});

  /** `from` must not be able to open a connection to a listener in `other`. */
  async function expectUnreachable(from: Sandbox, other: Sandbox) {
    // From the interface, not the hostname: a sandbox may map its own name to 127.0.0.1, and a
    // connection to our own loopback is refused whether or not sandboxes are kept apart.
    const address = (await other.exec("node -", { stdin: ADDRESS })).stdout.trim();
    expect(address, "the other sandbox's address on the sandbox network").toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(address, "the other sandbox's address on the sandbox network").not.toMatch(/^127\./);
    expect((await from.exec("node -", { stdin: ADDRESS })).stdout.trim(), "two sandboxes, two addresses").not.toBe(address);
    const listener = await other.spawn!(["node", "-e", 'require("net").createServer((c) => c.end("hi")).listen(7654, "0.0.0.0")']);
    try {
      await until("the listener", async () => (await other.exec("node -", { stdin: CONNECT.replace("process.argv[2]", '"127.0.0.1"').replace("process.argv[3]", "7654") })).stdout.trim() === "connected");
      const r = await from.exec(`node - ${address} 7654`, { stdin: CONNECT, timeoutMs: 30_000 });
      expect(r.stdout.trim(), `sandbox to sandbox (${address})`).not.toBe("connected");
    } finally {
      listener.kill();
    }
  }

  describe(`sandbox conformance: ${name}`, () => {
    beforeAll(async () => {
      proxy = new EgressProxy({ local: { [LOCAL_HOST]: (_req, res) => void res.end("through the proxy"), [GIT_HOST]: git.handler } });
      proxyPort = (await proxy.listen(0)).port;
      decoy = createServer((_req, res) => void res.end("decoy"));
      await new Promise<void>((r) => decoy.listen(0, "0.0.0.0", r));
      decoyPort = (decoy.address() as AddressInfo).port;
      target = await opts.setup({ proxyPort, decoyPort });
      shared = track(await create());
    }, timeout * 3);

    afterAll(async () => {
      await Promise.all(made.map((s) => s.destroy().catch(() => {})));
      await target?.close();
      await proxy?.close();
      await new Promise((r) => decoy?.close(r));
    }, timeout);

    it("says what it can do", () => {
      const c = target.provider.capabilities?.();
      expect(c, "capabilities() is required").toBeDefined();
      expect(["container", "sandboxed-container", "vm"]).toContain(c!.isolation);
      expect(c!.snapshots).toBe(Boolean(target.provider.snapshot));
    });

    describe("exec", () => {
      it("returns stdout, stderr and the exit code", async () => {
        const r = await shared.exec("echo out; echo err >&2; exit 3");
        expect(r).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
      }, timeout);

      it("runs in cwd with env, and feeds stdin", async () => {
        const r = await shared.exec('printf "%s|%s|" "$PWD" "$GREETING"; cat', { cwd: "/tmp", env: { GREETING: "hello world = 'quoted'" }, stdin: "from stdin ✓" });
        expect(r.stdout).toBe("/tmp|hello world = 'quoted'|from stdin ✓");
        expect(r.exitCode).toBe(0);
      }, timeout);

      it("gives commands without stdin an empty one", async () => {
        const r = await shared.exec("cat; echo done", { timeoutMs: 20_000 });
        expect(r.stdout).toBe("done\n");
      }, timeout);

      it("fails when cwd does not exist", async () => {
        expect((await shared.exec("true", { cwd: "/no/such/dir" })).exitCode).not.toBe(0);
      }, timeout);

      it("streams stdout while the command runs", async () => {
        const seen: { at: number; chunk: string }[] = [];
        const started = Date.now();
        const r = await shared.exec("echo first; sleep 2; echo second", { onStdout: (chunk) => seen.push({ at: Date.now() - started, chunk }) });
        expect(r.stdout).toBe("first\nsecond\n");
        expect(seen[0]!.chunk).toContain("first");
        expect(seen[0]!.at).toBeLessThan(1900);
      }, timeout);

      it("keeps large output intact", async () => {
        const r = await shared.exec("head -c 3000000 /dev/zero | tr '\\0' 'x'");
        expect(r.stdout.length).toBe(3_000_000);
      }, timeout);

      it("keeps the end of an output longer than asked for, and says so", async () => {
        const r = await shared.exec("head -c 3000000 /dev/zero | tr '\\0' 'x'; echo; echo the end", { maxOutput: 10 });
        expect(r).toEqual({ exitCode: 0, stdout: "x\nthe end\n", stderr: "", truncated: true });
      }, timeout);

      it("returns the exit code of a command that ends without reading its input", async () => {
        expect((await shared.exec("exit 3", { stdin: "x".repeat(5_000_000) })).exitCode).toBe(3);
      }, timeout);

      it("stops the command and what it started when the timeout passes", async () => {
        const started = Date.now();
        const r = await shared.exec("sleep 31001 & sleep 31001", { timeoutMs: 1500 });
        expect(r.exitCode).not.toBe(0);
        expect(Date.now() - started).toBeLessThan(20_000);
        await until("the timed-out processes to stop", async () => (await shared.exec(sleeping(31001))).stdout.trim() === "0");
      }, timeout);

      it("stops the command and what it started when the run is cancelled", async () => {
        const abort = new AbortController();
        const running = shared.exec("sleep 31002 & sleep 31002", { signal: abort.signal });
        await until("the command to start", async () => (await shared.exec(sleeping(31002))).stdout.trim() === "2");
        abort.abort();
        expect((await running).exitCode).not.toBe(0);
        await until("the cancelled processes to stop", async () => (await shared.exec(sleeping(31002))).stdout.trim() === "0");
      }, timeout);

      it("runs commands side by side", async () => {
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) => shared.exec(`sleep 1; echo ${i}`)));
        expect(results.map((r) => r.stdout.trim())).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
      }, timeout);
    });

    describe("files", () => {
      it("writes a file, creating its directory, and reads it back", async () => {
        const path = `/tmp/conformance-${randomUUID()}/nested/file.txt`;
        const content = `line one\n"quotes" $HOME \`ticks\` ✓ ünïcödé\n${"x".repeat(200_000)}\nno trailing newline`;
        await shared.writeFile(path, content);
        expect(await shared.readFile(path)).toBe(content);
        await shared.writeFile(path, "");
        expect(await shared.readFile(path)).toBe("");
      }, timeout);

      it("rejects reading a file that is not there", async () => {
        await expect(shared.readFile("/tmp/no-such-file")).rejects.toThrow(/no-such-file/);
      }, timeout);
    });

    describe("spawn", () => {
      it("pipes bytes to and from a process", async () => {
        const proc = await shared.spawn!(["sh", "-c", "cat; echo to-stderr >&2; exit 4"]);
        let out = "";
        let err = "";
        proc.onData((d) => (out += Buffer.from(d).toString()));
        proc.onStderr((d) => (err += Buffer.from(d).toString()));
        const exit = new Promise<number>((r) => proc.onExit(r));
        proc.write("one\n");
        await until("the echo", async () => out === "one\n");
        proc.write("two\n");
        proc.end();
        expect(await exit).toBe(4);
        expect(out).toBe("one\ntwo\n");
        expect(err).toBe("to-stderr\n");
      }, timeout);

      it("gives a shell a terminal that can be resized", async () => {
        if (target.provider.capabilities?.().terminal === false) return;
        const proc = await shared.spawn!(["sh"], { pty: { cols: 80, rows: 24 }, cwd: "/tmp", env: { CONFORMANCE: "yes" } });
        let out = "";
        proc.onData((d) => (out += Buffer.from(d).toString()));
        const exit = new Promise<number>((r) => proc.onExit(r));
        proc.write('echo "size=$(stty size) cwd=$PWD env=$CONFORMANCE term=$TERM"\n');
        await until("the terminal's size", async () => /size=24 80 cwd=\/tmp env=yes term=xterm-256color/.test(out));
        proc.resize(100, 30);
        await until("the new size", async () => {
          proc.write('echo "now=$(stty size)"\n');
          await new Promise((r) => setTimeout(r, 300));
          return /now=30 100/.test(out);
        });
        proc.write("exit 7\n");
        expect(await exit).toBe(7);
      }, timeout);

      it("holds its output while it is paused, and gives all of it after", async () => {
        const proc = await shared.spawn!(["sh", "-c", "head -c 100000000 /dev/zero; exit 5"]);
        if (!proc.pause || !proc.resume) return proc.kill();
        const exit = new Promise<number>((r) => proc.onExit(r));
        let got = 0;
        proc.onData((d) => {
          if (!got) proc.pause!();
          got += d.length;
        });
        await until("the first output", async () => got > 0);
        await new Promise((r) => setTimeout(r, 1000));
        expect(got).toBeLessThan(50_000_000);
        proc.resume();
        expect(await exit).toBe(5);
        expect(got).toBe(100_000_000);
      }, timeout);

      it("kill stops the process and what it started", async () => {
        const proc = await shared.spawn!(["sh", "-c", "sleep 31003 & sleep 31003"]);
        const exit = new Promise<number>((r) => proc.onExit(r));
        await until("the process to start", async () => (await shared.exec(sleeping(31003))).stdout.trim() === "2");
        proc.kill();
        await exit;
        await until("the killed processes to stop", async () => (await shared.exec(sleeping(31003))).stdout.trim() === "0");
      }, timeout);
    });

    describe("lifecycle", () => {
      it("lists a sandbox with its run, and no longer once destroyed", async () => {
        const runId = randomUUID();
        const sandbox = track(await create({ run: runId, blueprint: "conformance" }));
        expect((await target.list()).find((s) => s.id === sandbox.id)).toMatchObject({ runId });
        await sandbox.destroy();
        await until("the sandbox to be gone", async () => !(await target.list()).some((s) => s.id === sandbox.id));
        expect((await sandbox.exec("true", { timeoutMs: 10_000 }).catch(() => ({ exitCode: 1 }))).exitCode).not.toBe(0);
        // Destroying twice (a run's cleanup racing the reaper) is not an error.
        await sandbox.destroy();
      }, timeout);

      it("lists an idle pooled sandbox by age until a run adopts it", async () => {
        const startedAt = Date.now() - 5000;
        const runId = randomUUID();
        // Label values as the warm pool writes them: a pool key is not a tidy identifier.
        const organization = randomUUID();
        const sandbox = track(await create({ pooled: String(startedAt), organization, pool: `${organization}|default|owner/repo|feature/branch_1`, worker: "0a1b2c3d" }));
        const idle = (await target.list()).find((s) => s.id === sandbox.id);
        expect(idle).toMatchObject({ idleSince: startedAt, worker: "0a1b2c3d" });
        expect(idle!.runId).toBeUndefined();
        await sandbox.adopt?.(runId);
        if (sandbox.adopt) {
          const adopted = await until("the adopted sandbox", async () => (await target.list()).find((s) => s.id === sandbox.id && s.runId === runId));
          expect(adopted.idleSince).toBeUndefined();
        }
        expect((await sandbox.exec("echo still here")).stdout).toBe("still here\n");
      }, timeout);
    });

    describe("snapshots", () => {
      it("starts a new sandbox from a snapshot of another, then removes it", async () => {
        const provider = target.provider;
        if (!provider.snapshot) return;
        const source = track(await create());
        const marker = randomUUID();
        // Under $HOME: what a repo snapshot holds is the clone and what setup.sh left in the home directory.
        expect((await source.exec(`mkdir -p "$HOME/conformance/deep" && printf %s ${marker} > "$HOME/conformance/deep/marker" && chmod 600 "$HOME/conformance/deep/marker"`)).exitCode).toBe(0);
        const image = await provider.snapshot(source, `conformance/${marker}`);
        // The source keeps working after its snapshot was taken.
        expect((await source.exec("echo alive")).stdout).toBe("alive\n");
        await source.destroy();

        const restored = track(await create(undefined, image));
        const r = await restored.exec('cat "$HOME/conformance/deep/marker"; stat -c " %a %u" "$HOME/conformance/deep/marker"; id -u');
        const [line, uid] = r.stdout.trim().split("\n");
        expect(line).toBe(`${marker} 600 ${uid}`);
        await restored.destroy();
        // A worker finds what another one left behind by the name it was taken under.
        const listed = async () => (await provider.listSnapshots?.())?.map((s) => s.name);
        if (provider.listSnapshots) expect(await listed()).toContain(`conformance-${marker}`);
        if (provider.removeSnapshot) await until("the snapshot to be removed", () => provider.removeSnapshot!(image), 60_000);
        if (provider.listSnapshots && provider.removeSnapshot) expect(await listed()).not.toContain(`conformance-${marker}`);
      }, timeout * 3);
    });

    describe("network", () => {
      it("reaches the proxy and nothing else", async () => {
        if (!target.proxyHost) return;
        const host = target.proxyHost;
        const blocked: BlockedRequest[] = [];
        const lease = proxy.lease({ allow: [], onBlocked: (b) => blocked.push(b) });
        const env = proxyEnv(lease.url(host, proxyPort), [host]);
        const node = async (script: string, ...args: string[]) => (await shared.exec(`node - ${args.join(" ")}`, { stdin: script, env, timeoutMs: 30_000 })).stdout.trim();
        try {
          expect(await node(GET, `http://${LOCAL_HOST}/`), "a host served by the proxy").toBe("200 through the proxy");
          expect(await node(GET, "http://example.com/"), "a host that is not allowed").toMatch(/^403/);
          expect(blocked).toEqual([{ host: "example.com", port: 80 }]);
          expect(await node(CONNECT, host, String(proxyPort)), "the proxy's port").toBe("connected");
          expect(await node(CONNECT, host, String(decoyPort)), "another port on the proxy's machine").not.toBe("connected");
          expect(await node(CONNECT, "1.1.1.1", "80"), "the internet, bypassing the proxy").not.toBe("connected");
          expect(await node(CONNECT, "1.1.1.1", "443"), "the internet, bypassing the proxy").not.toBe("connected");
          expect(await node(RESOLVE, "example.com"), "outside names").toBe("unresolved");
        } finally {
          lease.release();
        }
      }, timeout);

      /** Java and Go need more than the proxy's variables (gustwork#401, gustwork#402). What the worker starts for them has to outlive its own command. */
      it("keeps a proxy on the sandbox's loopback address for programs that take no password", async () => {
        const host = target.proxyHost ?? "127.0.0.1";
        const blocked: BlockedRequest[] = [];
        const lease = proxy.lease({ allow: [], onBlocked: (b) => blocked.push(b) });
        const node = async (script: string, ...args: string[]) => (await shared.exec(`node - ${args.join(" ")}`, { stdin: script, env: { HTTP_PROXY: `http://127.0.0.1:${JAVA_PROXY_PORT}` }, timeoutMs: 30_000 })).stdout.trim();
        try {
          const env = await prepareSandbox(shared, proxyEnv(lease.url(host, proxyPort), [host]));
          expect(env.JAVA_TOOL_OPTIONS).toContain(`-Dhttps.proxyPort=${JAVA_PROXY_PORT}`);
          expect(await node(CONNECT, "127.0.0.1", String(JAVA_PROXY_PORT))).toBe("connected");
          // It adds the run's password to whatever it is sent, so another sandbox on the same network may not find it.
          expect(await node(CONNECT, await node(ADDRESS), String(JAVA_PROXY_PORT)), "its port on the sandbox's own network").toBe("error ECONNREFUSED");
          expect((await shared.exec('cat "${XDG_CONFIG_HOME:-$HOME/.config}/go/env"')).stdout).toContain("GOPROXY=http://go.gustwork.internal,direct\n");
          if (!target.proxyHost) return;
          expect(await node(GET, `http://${LOCAL_HOST}/`), "a host served by the proxy").toBe("200 through the proxy");
          expect(await node(GET, "http://example.com/"), "a host that is not allowed").toMatch(/^403/);
          expect(blocked).toEqual([{ host: "example.com", port: 80 }]);
        } finally {
          lease.release();
        }
      }, timeout);

      /**
       * Guest teams (gustwork#221, docs/permissions.md): a run of a guest team limited to paths
       * pushes from inside the sandbox through the proxy's git gateway, and a push that changes a
       * file outside its paths never reaches the code host. Needs git on this machine only.
       */
      it("refuses a push from the sandbox that changes files outside the run's paths", async () => {
        if (!target.proxyHost) return;
        const host = target.proxyHost;
        const up = await startGitUpstream();
        const lease = proxy.lease({ allow: [] });
        try {
          const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
          const work = await up.repo("conformance/mono", { "services/payments/ledger.ts": lines, "services/billing/invoice.ts": lines, "README.md": "mono\n" });
          const revoke = git.grant(lease.token, { repo: "conformance/mono", pushBranch: "gustwork/scoped-1", remote: async () => ({ url: up.url("conformance/mono"), headers: up.headers }), pathScopes: ["services/payments/**"], pathBase: "main" });
          const env = proxyEnv(lease.url(host, proxyPort), [host]);
          const push = async (body: string) => (await shared.exec(`node - http://${GIT_HOST}/conformance/mono.git/git-receive-pack`, { stdin: PUSH, env: { ...env, PUSH_BODY: body }, timeoutMs: 90_000 })).stdout.trim();
          const heads = async () => up.git(["for-each-ref", "--format=%(refname)", "refs/heads"], up.bare("conformance/mono"));
          const { writeFileSync } = await import("node:fs");
          const { join } = await import("node:path");
          const commit = async (files: Record<string, string>, message: string) => {
            for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
            await up.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", message], work);
          };
          try {
            await up.git(["checkout", "-q", "-b", "outside"], work);
            await commit({ "services/payments/ledger.ts": `${lines}\nmine`, "services/billing/invoice.ts": `${lines}\nnot mine` }, "both");
            const refused = await push(await pushBody(up, work, "refs/heads/gustwork/scoped-1"));
            expect(refused, "a push outside the paths").toMatch(/^200 .*changes services\/billing\/invoice\.ts/);
            expect(refused).toMatch(/ng refs\/heads\/gustwork\/scoped-1/);
            expect(await heads(), "nothing reached the code host").not.toContain("gustwork/scoped-1");

            await up.git(["checkout", "-q", "-b", "inside", "main"], work);
            await commit({ "services/payments/ledger.ts": `${lines}\nmine` }, "payments only");
            const accepted = await push(await pushBody(up, work, "refs/heads/gustwork/scoped-1"));
            expect(accepted, "a push inside the paths").toMatch(/^200 .*ok refs\/heads\/gustwork\/scoped-1/);
            expect(await heads()).toContain("refs/heads/gustwork/scoped-1");

            // A merge of main and an older commit that keeps that commit's billing file: no file differs
            // from both parents but payments, yet against main the branch reverts billing's fix.
            const old = (await up.git(["rev-parse", "main"], work)).trim();
            await up.git(["checkout", "-q", "main"], work);
            await commit({ "services/billing/invoice.ts": `${lines}\nfix` }, "billing fix");
            await up.git(["push", "-q", up.bare("conformance/mono"), "main"], work);
            await up.git(["checkout", "-q", "-b", "merging"], work);
            await up.git(["checkout", "-q", old, "--", "services/billing/invoice.ts"], work);
            writeFileSync(join(work, "services/payments/ledger.ts"), `${lines}\nmerge`);
            await up.git(["add", "."], work);
            const tree = (await up.git(["write-tree"], work)).trim();
            const merge = (await up.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", "HEAD", "-p", old, "-m", "merge"], work)).trim();
            await up.git(["reset", "-q", "--hard", merge], work);
            const merged = await push(await pushBody(up, work, "refs/heads/gustwork/scoped-1/pr-2"));
            expect(merged, "a merge that reverts a file outside the paths").toMatch(/^200 .*changes services\/billing\/invoice\.ts against main/);
            expect(await heads()).not.toContain("refs/heads/gustwork/scoped-1/pr-2");
          } finally {
            revoke();
          }
        } finally {
          lease.release();
          await up.close();
        }
      }, timeout);

      it("cannot reach another sandbox", async () => {
        if (!target.proxyHost || opts.skip?.includes("sandbox-to-sandbox")) return;
        const other = track(await create());
        try {
          await expectUnreachable(shared, other);
        } finally {
          await other.destroy();
        }
      }, timeout);
    });

    /**
     * Hosted Gustwork runs different companies' agents on the same machines (docs/hosted.md
     * section 3). The warm pools on top of this provider must keep them apart: nothing warm
     * is shared, and the network keeps their sandboxes from each other.
     */
    describe("two organizations", () => {
      it("never start from each other's pool or snapshot, and cannot reach each other", async () => {
        const [orgA, orgB] = [randomUUID(), randomUUID()];
        const snapshots = Boolean(target.provider.snapshot);
        const marker = '"$HOME/conformance/organization"';
        const creates: { id: string; image?: string; labels: Record<string, string> }[] = [];
        const real = target.provider;
        const provider: SandboxProvider = {
          create: async (o) => {
            const sandbox = track(await real.create(o));
            creates.push({ id: sandbox.id, image: o.image, labels: o.labels ?? {} });
            return sandbox;
          },
          capabilities: real.capabilities?.bind(real),
          snapshot: real.snapshot?.bind(real),
          removeSnapshot: real.removeSnapshot?.bind(real),
          isSnapshot: real.isSnapshot?.bind(real),
        };
        const logs: string[] = [];
        const worker = randomUUID().slice(0, 8);
        const warm = new WarmSandboxes({
          provider,
          worker,
          access: () => ({ origin: { url: "http://git.gustwork.internal/conformance/repo.git" }, env: {}, release: () => {} }),
          // No git here: a snapshot that holds its organization's id stands in for one that holds its code.
          build: async (input, now) => {
            const organization = input.labels!.organization!;
            const sandbox = await input.provider.create({ image: input.image, labels: { ...input.labels, snapshot: input.name, pooled: String(now()) } });
            try {
              const r = await sandbox.exec(`mkdir -p "$HOME/conformance" && printf %s ${organization} > ${marker}`);
              if (r.exitCode !== 0) throw new Error(`could not write the marker: ${r.stderr}`);
              return { image: await input.provider.snapshot!(sandbox, input.name), commit: organization, builtAt: now() };
            } finally {
              await sandbox.destroy().catch(() => {});
            }
          },
          now: () => Date.now(),
          log: (m) => logs.push(m),
        });
        // The same environment, repository and branch: only the organization differs.
        const of = (organizationId: string): WarmTarget => ({
          organizationId,
          environmentId: null,
          environmentName: "conformance",
          // Providers start their default image when none is named.
          image: opts.image as string,
          repo: "conformance/repo",
          base: "main",
          poolSize: 1,
          snapshotIntervalMinutes: snapshots ? 60 : 0,
        });
        const [a, b] = [of(orgA), of(orgB)];
        const ready = (t: WarmTarget) => {
          const d = warm.describe(t);
          return Boolean(d && d.idle === 1 && (!snapshots || d.snapshot));
        };
        const made = (s: Sandbox) => creates.find((c) => c.id === s.id)!;
        const built: string[] = [];
        try {
          await warm.sync(orgA, [a]);
          await warm.sync(orgB, [b]);
          // A timeout alone says nothing: what the pools and the snapshot builds logged says why.
          const withLogs = (err: unknown): never => {
            throw new Error(`${err instanceof Error ? err.message : String(err)}\n${logs.join("\n")}`);
          };
          await until("both organizations' pools", async () => ready(a) && ready(b), timeout * 2).catch(withLogs);
          const snapA = warm.describe(a)!.snapshot?.image;
          const snapB = warm.describe(b)!.snapshot?.image;
          if (snapshots) {
            built.push(snapA!, snapB!);
            expect(snapA, "one snapshot per organization").not.toBe(snapB);
          }

          const forA = await warm.claim(a, { labels: { run: randomUUID() } });
          const forB = await warm.claim(b, { labels: { run: randomUUID() } });
          expect(forA.warm, "A's sandbox comes from A's pool").toBe(true);
          expect(forB.warm, "B's sandbox comes from B's pool").toBe(true);
          expect(made(forA)).toMatchObject({ image: snapA ?? a.image, labels: { organization: orgA, pool: targetKey(a) } });
          expect(made(forB)).toMatchObject({ image: snapB ?? b.image, labels: { organization: orgB, pool: targetKey(b) } });
          if (snapshots) {
            expect((await forA.exec(`cat ${marker}`)).stdout, "A's sandbox starts from A's snapshot").toBe(orgA);
            expect((await forB.exec(`cat ${marker}`)).stdout, "B's sandbox starts from B's snapshot").toBe(orgB);
            expect(snapshotName(a, worker)).toContain(orgA);
            // A snapshot's reference is not an image anyone may name, whoever built it.
            const before = creates.length;
            await expect(warm.claim(b, { image: snapA }), "B naming A's snapshot").rejects.toThrow(/snapshot reference/);
            await expect(warm.claim({ ...b, image: snapA! }), "B's environment naming A's snapshot").rejects.toThrow(/snapshot reference/);
            expect(creates.length, "nothing was started for the refused claims").toBe(before);
          }
          // Every sandbox started for either organization says whose it is, and no snapshot started the other's.
          for (const c of creates) {
            expect([orgA, orgB], `sandbox ${c.id}`).toContain(c.labels.organization);
            if (snapshots && c.image === snapA) expect(c.labels.organization).toBe(orgA);
            if (snapshots && c.image === snapB) expect(c.labels.organization).toBe(orgB);
          }

          // With A's pool empty, A's next sandbox is a cold start; B's idle sandbox stays B's.
          await warm.sync(orgA, [{ ...a, poolSize: 0 }]);
          await until("B's pool to refill", async () => warm.describe(b)?.idle === 1, timeout).catch(withLogs);
          const idleB = creates.filter((c) => c.labels.organization === orgB && c.labels.pooled).at(-1)!;
          const cold = await warm.claim({ ...a, poolSize: 0 }, { labels: { run: randomUUID() } });
          expect(cold.warm, "a cold start for A").toBeFalsy();
          expect(cold.id).not.toBe(idleB.id);
          expect(made(cold).labels).toMatchObject({ organization: orgA });
          if (snapshots) expect(made(cold).image, "never B's snapshot").not.toBe(snapB);
          expect(warm.describe(b)?.idle, "B's pool is untouched").toBe(1);

          if (target.proxyHost && !opts.skip?.includes("sandbox-to-sandbox")) {
            await expectUnreachable(forA, forB);
            await expectUnreachable(forB, forA);
          }
        } finally {
          await warm.settled().catch(() => {});
          await warm.close();
          await Promise.all(creates.map((c) => destroyMade(c.id)));
          for (const image of built) {
            if (real.removeSnapshot) await until("the snapshot to be removed", () => real.removeSnapshot!(image), 60_000).catch(() => {});
          }
        }
      }, timeout * 6);
    });
  });
}
