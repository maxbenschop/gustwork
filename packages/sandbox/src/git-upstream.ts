import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * A git host for the conformance suite: bare repositories on this machine served over smart HTTP by
 * `git http-backend`, behind a fixed credential, as the git gateway reaches GitHub. Needs git here,
 * never in the sandbox.
 */
export interface GitUpstream {
  url: (repo: string) => string;
  headers: Record<string, string>;
  /** Runs git in `cwd` (default: the host's directory). */
  git: (args: string[], cwd?: string) => Promise<string>;
  /** A bare repository `repo` with these files on main. Returns a work tree cloned from it. */
  repo: (repo: string, files: Record<string, string>) => Promise<string>;
  bare: (repo: string) => string;
  close: () => Promise<void>;
}

const CREDENTIAL = `Basic ${Buffer.from("x-access-token:conformance").toString("base64")}`;

export async function startGitUpstream(): Promise<GitUpstream> {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-conformance-git-"));
  const git = (args: string[], cwd = dir) =>
    new Promise<string>((resolve, reject) =>
      execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } }, (err, stdout, stderr) =>
        err ? reject(Object.assign(err, { stderr })) : resolve(stdout),
      ),
    );
  const server: Server = createServer((req, res) => {
    if (req.headers.authorization !== CREDENTIAL) return void res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
    const url = new URL(req.url!, "http://x");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: join(dir, "upstream"),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method!,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_USER: "x-access-token",
        ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: String(req.headers["git-protocol"]) } : {}),
      },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on("data", (d: Buffer) => out.push(d));
    cgi.on("close", () => {
      const all = Buffer.concat(out);
      const end = all.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const h of all.subarray(0, end).toString().split("\r\n")) {
        const [k, ...v] = h.split(": ");
        if (k!.toLowerCase() === "status") status = parseInt(v.join(": "));
        else headers[k!] = v.join(": ");
      }
      res.writeHead(status, headers).end(all.subarray(end + 4));
    });
  });
  const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)));
  const bare = (repo: string) => join(dir, "upstream", `${repo}.git`);
  return {
    url: (repo) => `http://127.0.0.1:${port}/${repo}.git`,
    headers: { authorization: CREDENTIAL },
    git,
    bare,
    async repo(repo, files) {
      mkdirSync(bare(repo), { recursive: true });
      await git(["init", "-q", "--bare", "-b", "main", bare(repo)]);
      // As GitHub does: pushes, partial clones and fetching a commit by its id.
      for (const [k, v] of [["http.receivepack", "true"], ["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]]) await git(["config", k!, v!], bare(repo));
      const work = join(dir, "work", repo);
      mkdirSync(work, { recursive: true });
      await git(["init", "-q", "-b", "main", work]);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), text);
      }
      await git(["add", "."], work);
      await git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], work);
      await git(["push", "-q", bare(repo), "main"], work);
      return work;
    },
    async close() {
      await new Promise((r) => server.close(r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const pkt = (s: string) => `${(Buffer.byteLength(s) + 4).toString(16).padStart(4, "0")}${s}`;

/**
 * The body `git push` would send to create `ref` at the work tree's HEAD: the command, then a thin
 * pack of what the upstream's main lacks. Base64, to hand to a sandbox in an environment variable.
 */
export async function pushBody(up: GitUpstream, work: string, ref: string): Promise<string> {
  const head = (await up.git(["rev-parse", "HEAD"], work)).trim();
  const pack = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", ["pack-objects", "--stdout", "--thin", "--revs", "-q"], { cwd: work });
    const out: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pack-objects exited with ${code}`))));
    child.stdin.end(`${head}\n^main\n`);
  });
  const commands = `${pkt(`${"0".repeat(40)} ${head} ${ref}\0report-status side-band-64k\n`)}0000`;
  return Buffer.concat([Buffer.from(commands, "latin1"), pack]).toString("base64");
}
