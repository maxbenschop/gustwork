import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Agent, createServer as createHttp, request, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecResult, Sandbox } from "@gustwork/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proxyEnv } from "../src/index";
import { EgressProxy, type BlockedRequest, type Lease } from "../src/proxy";
import { JAVA_PROXY_PORT, prepareSandbox } from "../src/sandbox";

/**
 * The scripts run for real, in a shell of this computer with a home and a PATH of their own, and what
 * they start talks to a real proxy. Only the port differs, so that two test runs don't meet.
 */
let dir: string;
let home: string;
let bin: string;
let port: number;
/** Variables of the sandbox's image. */
let image: Record<string, string>;
let proxy: EgressProxy;
let lease: Lease;
let env: Record<string, string>;
let blocked: BlockedRequest[];
let upstream: Server;
let echo: ReturnType<typeof createTcp>;
let logged: string[];

const listen = (s: { listen: (p: number, h: string, cb: () => void) => unknown; address: () => unknown }) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
const program = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
const sandbox: Pick<Sandbox, "exec"> = {
  exec: (command, opts) =>
    new Promise<ExecResult>((resolve) =>
      execFile("/bin/sh", ["-c", command.replace(String(JAVA_PROXY_PORT), String(port))], { cwd: dir, env: { ...image, ...opts?.env } }, (err, stdout, stderr) =>
        resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
      ),
    ),
};
const freePort = async () => {
  const server = createTcp();
  const free = await listen(server);
  await new Promise((r) => server.close(r));
  return free;
};
/** As for a new sandbox: with nothing on the port yet. */
const prepare = async () => ((port = await freePort()), prepareSandbox(sandbox, env, (m) => logged.push(m)));

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "gustwork-prepare-"));
  home = join(dir, "home");
  bin = join(dir, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  // Nothing else of this computer's: it may have Go or Java itself.
  for (const name of ["sh", "grep", "dirname", "mkdir"]) symlinkSync(["/bin", "/usr/bin"].map((d) => join(d, name)).find(existsSync)!, join(bin, name));
  symlinkSync(process.execPath, join(bin, "node"));
  // Only the process that stays has a channel to its parent. It says who it is, so that it can be stopped.
  writeFileSync(join(dir, "pids"), "");
  writeFileSync(join(dir, "pid.cjs"), `if (process.send) require("node:fs").appendFileSync(${JSON.stringify(join(dir, "pids"))}, process.pid + "\\n");`);
  image = { HOME: home, PATH: bin, NODE_OPTIONS: `--require ${join(dir, "pid.cjs")}` };

  upstream = createHttp((req, res) => {
    if (req.url === "/chunked") return (res.write("one "), void setTimeout(() => res.end("two"), 20));
    if (req.url === "/slow") return void res.write("a start");
    let size = 0;
    req.on("data", (d: Buffer) => (size += d.length)).on("end", () => res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, size, auth: req.headers["proxy-authorization"] ?? null })));
  });
  const upstreamPort = await listen(upstream);
  echo = createTcp((s) => s.on("error", () => {}).pipe(s));
  const echoPort = await listen(echo);
  proxy = new EgressProxy({ connect: (to) => connect(to === 443 ? echoPort : upstreamPort, "127.0.0.1") });
  blocked = [];
  logged = [];
  lease = proxy.lease({ allow: ["allowed.test"], onBlocked: (b) => blocked.push(b) });
  env = proxyEnv(lease.url("127.0.0.1", (await proxy.listen(0, "127.0.0.1")).port), ["egress.internal"]);
});

afterEach(async () => {
  for (const pid of readFileSync(join(dir, "pids"), "utf8").split("\n").filter(Boolean)) {
    try {
      process.kill(Number(pid));
    } catch {
      // It never got to listen.
    }
  }
  await proxy.close();
  upstream.closeAllConnections();
  upstream.close();
  echo.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What a JVM does for an HTTPS address: a tunnel, without a password. Resolves with what came back through it. */
function tunnel(target: string, sent = Buffer.from("ping")): Promise<{ status: string; echoed?: Buffer }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let got = Buffer.alloc(0);
    let status: string | undefined;
    s.on("error", reject).on("close", () => status && !status.includes(" 200 ") && resolve({ status }));
    s.on("data", (d: Buffer) => {
      got = Buffer.concat([got, d]);
      if (!status) {
        const end = got.indexOf("\r\n\r\n");
        if (end < 0) return;
        status = got.subarray(0, got.indexOf("\r\n")).toString();
        if (!status.includes(" 200 ")) return void s.destroy();
        got = got.subarray(end + 4);
        s.write(sent);
      }
      if (got.length < sent.length) return;
      s.destroy();
      resolve({ status, echoed: got });
    });
  });
}

/** And for an HTTP one: the whole address in the request, again without a password. */
function plain(url: string, opts: { method?: string; body?: Buffer; agent?: Agent } = {}): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: url, method: opts.method, agent: opts.agent, headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d: string) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers })).on("error", reject);
    });
    req.on("error", reject).end(opts.body);
  });
}

describe("a proxy for programs that take no password (gustwork#401)", () => {
  it("lets them reach the hosts the run may reach, over HTTPS and HTTP", async () => {
    await prepare();
    const large = Buffer.alloc(3_000_000, "jar ");
    const r = await tunnel("allowed.test:443", large);
    expect(r.status).toContain(" 200 ");
    expect(r.echoed!.equals(large)).toBe(true);

    const got = await plain("http://allowed.test/a.pom?x=1");
    // The password was for the worker's proxy, and went no further.
    expect([got.status, JSON.parse(got.body)]).toEqual([200, { method: "GET", url: "/a.pom?x=1", host: "allowed.test", size: 0, auth: null }]);
    expect(JSON.parse((await plain("http://allowed.test/a.jar", { method: "PUT", body: large })).body)).toMatchObject({ method: "PUT", size: large.length });
    expect((await plain("http://allowed.test/chunked")).body).toBe("one two");
    expect(blocked).toEqual([]);
  });

  it("refuses every other host as the worker's proxy does, and the run hears of it", async () => {
    await prepare();
    expect((await tunnel("blocked.test:443")).status).toContain(" 403 ");
    const r = await plain("http://blocked.test/");
    expect(r.status).toBe(403);
    expect(blocked.map((b) => `${b.host}:${b.port}`)).toEqual(["blocked.test:443", "blocked.test:80"]);
  });

  it("is of no use once the run's password isn't", async () => {
    await prepare();
    lease.release();
    expect((await tunnel("allowed.test:443")).status).toContain(" 407 ");
    expect((await plain("http://allowed.test/")).status).toBe(407);
  });

  it("is there for its own sandbox only: it adds the run's password to whatever it is sent", async () => {
    await prepare();
    const reach = (host: string) => new Promise<string>((r) => connect(port, host, () => r("connected")).on("error", (e: NodeJS.ErrnoException) => r(e.code!)));
    expect(await reach("127.0.0.1")).toBe("connected");
    const outside = Object.values(networkInterfaces()).flatMap((all) => all!.filter((a) => !a.internal && a.family === "IPv4").map((a) => a.address));
    for (const address of outside) expect(await reach(address), address).toBe("ECONNREFUSED");
  });

  it("points every JVM at it, without the password a JVM would print", async () => {
    const { JAVA_TOOL_OPTIONS, ...rest } = await prepare();
    expect(rest).toEqual(env);
    expect(JAVA_TOOL_OPTIONS).not.toContain(lease.token);
    const [direct, ...others] = JAVA_TOOL_OPTIONS!.split(" ").sort((a, b) => Number(b.includes("nonProxyHosts")) - Number(a.includes("nonProxyHosts")));
    expect(others).toEqual(["-Dhttp.proxyHost=127.0.0.1", "-Dhttp.proxyPort=23128", "-Dhttps.proxyHost=127.0.0.1", "-Dhttps.proxyPort=23128", "-Dmaven.resolver.transport=wagon"]);
    // The sandbox itself, under each of its names: a test that starts a server and calls it by one.
    expect(direct).toMatch(/^-Dhttp\.nonProxyHosts=localhost\|\*\.localhost\|127\.\*\|\[::1\]\|egress\.internal\|/);
    expect(direct!.split("|")).toContain(hostname());
    expect(logged).toEqual([]);
  });

  it("leaves the options of the image's own in place, after its own so that they win", async () => {
    image.JAVA_TOOL_OPTIONS = "-Xmx2g -Dhttps.proxyHost=corp.proxy";
    expect((await prepare()).JAVA_TOOL_OPTIONS).toMatch(/ -Dmaven\.resolver\.transport=wagon -Xmx2g -Dhttps\.proxyHost=corp\.proxy$/);
  });

  it("survives clients that break off, and serves several requests on one connection", async () => {
    await prepare();
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((resolve) => {
        const s = connect(port, "127.0.0.1", () => {
          s.write(i % 2 ? "CONNECT allowed.test:443 HTTP/1.1\r\n\r\n" : "GET http://allowed.test/slow HTTP/1.1\r\nHost: allowed.test\r\n\r\n");
          if (i < 4) s.resetAndDestroy();
        });
        s.once("data", () => s.resetAndDestroy()).on("error", () => {}).on("close", () => resolve());
      });
    }
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const urls: string[] = [];
    for (const path of ["/1", "/2", "/3"]) urls.push(JSON.parse((await plain(`http://allowed.test${path}`, { agent })).body).url);
    agent.destroy();
    expect(urls).toEqual(["/1", "/2", "/3"]);
  });

  it("changes nothing in a sandbox without Node.js, and says so when there is a Java to miss it", async () => {
    rmSync(join(bin, "node"));
    expect(await prepare()).toEqual(env);
    expect(logged).toEqual([]);
    program("java", "exit 0");
    expect(await prepare()).toEqual(env);
    expect(logged).toEqual([expect.stringMatching(/^Maven, Gradle and other Java programs can't download anything in this sandbox: the proxy they need didn't start \(.*node.*\)\. It takes Node\.js 18 or newer in the environment's image\.$/)]);
  });

  it("says why when it couldn't start", async () => {
    program("java", "exit 0");
    const taken = createTcp();
    port = await listen(taken);
    expect(await prepareSandbox(sandbox, env, (m) => logged.push(m))).toEqual(env);
    taken.close();
    expect(logged).toEqual([expect.stringContaining(`(listen EADDRINUSE: address already in use 127.0.0.1:${port})`)]);
  });

  it("isn't stopped by a shell profile that prints something, or a sandbox that is gone", async () => {
    port = await freePort();
    expect(await prepareSandbox({ exec: (c, o) => sandbox.exec(`echo welcome; ${c}`, o) }, env)).toHaveProperty("JAVA_TOOL_OPTIONS");
    expect(await prepareSandbox({ exec: () => Promise.reject(new Error("the sandbox is gone")) }, env, (m) => logged.push(m))).toEqual(env);
    expect(logged).toEqual([]);
  });
});

describe("Go's module proxy (gustwork#402)", () => {
  const LINE = "GOPROXY=http://go.gustwork.internal,direct\n";
  const file = () => join(home, ".config/go/env");
  const content = (path = file()) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
  const write = (text: string, path = file()) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text));

  it("goes into Go's own settings, not in a variable, and once", async () => {
    expect(await prepare()).not.toHaveProperty("GOPROXY");
    expect(content()).toBe(`\n${LINE}`);
    // A sandbox started from a snapshot has it already.
    await prepare();
    expect(content()).toBe(`\n${LINE}`);
  });

  it("keeps the other settings of an environment's own file, with or without a last line end", async () => {
    write("GOPRIVATE=git.acme.internal\nGOSUMDB=off");
    await prepare();
    expect(content()).toBe(`GOPRIVATE=git.acme.internal\nGOSUMDB=off\n${LINE}`);
  });

  it("leaves every other choice alone: in that file, a variable, or the image's Go", async () => {
    write("GOPROXY=https://goproxy.acme.internal\n");
    await prepare();
    expect(content()).toBe("GOPROXY=https://goproxy.acme.internal\n");

    rmSync(file());
    // `go env` prints what it would use, whichever of the two it comes from.
    program("go", '[ "$*" = "env GOPROXY" ] && echo https://goproxy.acme.internal,direct');
    await prepare();
    expect(content()).toBeUndefined();
    program("go", '[ "$*" = "env GOPROXY" ] && echo https://proxy.golang.org,direct');
    await prepare();
    expect(content()).toBe(`\n${LINE}`);
  });

  it("follows the image to where its Go keeps the file, or to nowhere", async () => {
    image.XDG_CONFIG_HOME = join(home, "xdg");
    await prepare();
    expect(content(join(home, "xdg/go/env"))).toBe(`\n${LINE}`);
    image.GOENV = join(home, "own/goenv");
    await prepare();
    expect(content(image.GOENV)).toBe(`\n${LINE}`);
    image.GOENV = "off";
    await prepare();
    expect(existsSync(join(dir, "off"))).toBe(false);
    expect(content()).toBeUndefined();
  });
});
