import type { Sandbox } from "@gustwork/core";
import { GO_HOST, GO_MIRROR } from "./go";

/**
 * What some programs need in a sandbox besides the variables of `proxyEnv` before they can use the
 * proxy: a JVM, and Go. The worker calls this for every sandbox that only reaches the proxy, after the
 * environment's config files are written, and gives the result to every command (`withEnv`).
 *
 * It never throws: everything else in the sandbox works without it. `log` hears what doesn't.
 */
export async function prepareSandbox(sandbox: Pick<Sandbox, "exec">, env: Record<string, string>, log: (message: string) => void = () => {}): Promise<Record<string, string>> {
  const [java] = await Promise.all([startJavaProxy(sandbox, env, log), useGoGateway(sandbox)]);
  return { ...env, ...java };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/*
 * Java (gustwork#401)
 *
 * A JVM ignores `HTTP_PROXY`. It takes a proxy's address from system properties, has none for a
 * password, and by default refuses to send one for an HTTPS tunnel. Maven, Gradle, its wrapper, sbt
 * and Coursier have settings of their own on top. So a sandbox gets a proxy on its own loopback
 * address that asks for no password and passes everything on to the worker's proxy with the run's
 * password added. The worker's proxy still decides, and reports what it refuses. `JAVA_TOOL_OPTIONS`,
 * which every JVM reads, points there.
 *
 * A JVM prints `JAVA_TOOL_OPTIONS` when it starts, so the password can't be in it. It stays in this
 * process's environment, like in that of every command of the run, and is in no file.
 */

/** Below the ports Linux hands out by itself, and not one anything well known listens on. */
export const JAVA_PROXY_PORT = 23128;

/**
 * `node -e JAVA_PROXY <port>`: starts the process that stays, waits until it listens, and prints what
 * the sandbox is called on its own network and the JVM options its image already has. CommonJS
 * without dependencies, for any Node.js from 18 on.
 */
const JAVA_PROXY = `
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const port = process.argv[1];
if (process.send) {
  process.title = "gustwork-proxy";
  const proxy = new URL(process.env.HTTP_PROXY);
  const to = { host: proxy.hostname.replace(/^\\[|\\]$/g, ""), port: Number(proxy.port || 80) };
  const auth = "Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64");
  const server = http.createServer((req, res) => {
    const { connection, "proxy-connection": _, ...headers } = req.headers;
    const up = http.request({ ...to, agent: false, method: req.method, path: req.url, headers: { ...headers, "proxy-authorization": auth } }, (answer) => {
      const { connection, "keep-alive": _, ...headers } = answer.headers;
      res.writeHead(answer.statusCode, answer.statusMessage, headers);
      answer.on("error", () => res.destroy()).pipe(res);
    });
    up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on("error", () => up.destroy()).on("close", () => up.destroy());
    req.on("error", () => up.destroy()).pipe(up);
  });
  // A large upload may take longer than the five minutes Node allows a request.
  server.requestTimeout = 0;
  server.on("connect", (req, client, head) => {
    const up = net.connect({ ...to, noDelay: true }, () => {
      up.write("CONNECT " + req.url + " HTTP/1.1\\r\\nHost: " + req.url + "\\r\\nProxy-Authorization: " + auth + "\\r\\n\\r\\n");
      up.write(head);
      client.pipe(up).pipe(client);
    });
    up.on("error", () => client.destroy()).on("close", () => client.destroy());
    client.on("error", () => up.destroy()).on("close", () => up.destroy());
  });
  server.on("error", (err) => process.send(err.message, () => process.exit(1)));
  server.listen(Number(port), "127.0.0.1", () => process.send("", () => {}));
} else {
  const child = require("node:child_process").spawn(process.execPath, [...process.execArgv, port], { detached: true, cwd: "/", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const failed = (why) => (console.error(why), process.exit(1));
  child.on("error", (err) => failed(err.message)).on("exit", (code) => failed("it stopped with exit code " + code));
  child.on("message", (problem) => {
    if (problem) failed(problem);
    const addresses = Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal).map((a) => a.address);
    console.log(JSON.stringify({ self: [os.hostname(), ...addresses], options: process.env.JAVA_TOOL_OPTIONS || "" }));
    process.exit(0);
  });
}
`;

/**
 * What every JVM is told. Maven from 3.9 on is the one tool that looks at none of the proxy
 * properties: its own HTTP client only reads settings.xml. The older one that comes with it does, and
 * https://maven.apache.org/guides/mini/guide-resolver-transport.html says how to choose it.
 */
function javaOptions(direct: string[], own: string): string {
  const hosts = [...new Set(["localhost", "*.localhost", "127.*", ...direct.filter((h) => h !== "127.0.0.1")])].map((h) => (h.includes(":") ? `[${h}]` : h));
  return [
    ...["http", "https"].flatMap((scheme) => [`-D${scheme}.proxyHost=127.0.0.1`, `-D${scheme}.proxyPort=${JAVA_PROXY_PORT}`]),
    `-Dhttp.nonProxyHosts=${hosts.join("|")}`,
    "-Dmaven.resolver.transport=wagon",
    // The image's own options come last, so they win.
    ...(own.trim() ? [own.trim()] : []),
  ].join(" ");
}

async function startJavaProxy(sandbox: Pick<Sandbox, "exec">, env: Record<string, string>, log: (message: string) => void): Promise<Record<string, string>> {
  try {
    const r = await sandbox.exec(`node -e ${quote(JAVA_PROXY)} ${JAVA_PROXY_PORT}`, { env, timeoutMs: 30_000 });
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").at(-1) || `exit code ${r.exitCode}`);
    // The last line: a login shell's profile may have printed something before it.
    const { self, options } = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { self: string[]; options: string };
    return { JAVA_TOOL_OPTIONS: javaOptions([...env.NO_PROXY!.split(","), ...self], options) };
  } catch (err) {
    // An image without Node.js. Without Java in it either, there is nobody to tell.
    const java = await sandbox.exec("command -v java", { timeoutMs: 30_000 }).catch(() => undefined);
    if (java?.exitCode === 0) {
      log(`Maven, Gradle and other Java programs can't download anything in this sandbox: the proxy they need didn't start (${err instanceof Error ? err.message : String(err)}). It takes Node.js 18 or newer in the environment's image.`);
    }
    return {};
  }
}

/*
 * Go (gustwork#402)
 *
 * The gateway goes in Go's own settings file, not in a variable: a variable would win from an
 * environment's `~/.config/go/env` and from `go env -w`. This way round, a `GOPROXY` variable, one that
 * is in the file already, and one the image's Go was set up with (`$GOROOT/go.env`) are all left alone.
 * It is written without Go in the image too, for a Go that is installed later.
 */
const USE_GO_GATEWAY = `f=\${GOENV:-\${XDG_CONFIG_HOME:-$HOME/.config}/go/env}
if [ "$f" = off ] || grep -qs '^GOPROXY=' "$f"; then exit; fi
if used=$(cd / && go env GOPROXY 2>/dev/null) && [ "$used" != "$1" ]; then exit; fi
mkdir -p "$(dirname "$f")" && printf '\\nGOPROXY=%s\\n' "$2" >> "$f"`;

async function useGoGateway(sandbox: Pick<Sandbox, "exec">) {
  // Without it `go` asks the mirror itself, which works for all but the large modules.
  await sandbox.exec(`sh -c ${quote(USE_GO_GATEWAY)} gustwork-go https://${GO_MIRROR},direct http://${GO_HOST},direct`, { timeoutMs: 30_000 }).catch(() => {});
}
