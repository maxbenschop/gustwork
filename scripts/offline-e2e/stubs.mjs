// Stand-ins for the services an air-gapped install runs inside its own network, for
// scripts/offline-e2e.sh and scripts/offline-e2e-k8s.sh: a GitHub Enterprise Server (REST API under /api/v3 plus git over
// smart HTTP) with one GitHub App installed on one repository, and a self-hosted model server
// (OpenAI-compatible). One process, no dependencies; it runs in the sandbox image because that
// has git and node.
//
// It checks credentials the way the real services do: the App's RS256 JWT against the public
// key in STUB_APP_PUBLIC_KEY_FILE, installation tokens it minted itself, and the model server's API
// key. GET /_state reports everything it was asked, including what it has no answer for.
import { execFileSync, spawn } from "node:child_process";
import { createPublicKey, createVerify, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGzip } from "node:zlib";

const PORT = Number(process.env.STUB_PORT ?? 8080);
// The address Gustwork reaches it at, for the links it hands out (scripts/offline-e2e-k8s.sh sets it).
const ORIGIN = process.env.STUB_ORIGIN ?? `http://stubs:${PORT}`;
const REPO = "acme/demo";
const APP = { id: Number(process.env.STUB_APP_ID ?? 4242), slug: "gustwork-offline", installation: 7 };
const BOT = `${APP.slug}[bot]`;
const MODEL = process.env.STUB_MODEL ?? "stub-model";
const MODEL_KEY = process.env.STUB_MODEL_KEY ?? "";
const appKey = createPublicKey(readFileSync(process.env.STUB_APP_PUBLIC_KEY_FILE ?? "/stub/app.pub", "utf8"));

const root = mkdtempSync(join(tmpdir(), "stub-git-"));
const bare = join(root, `${REPO}.git`);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

// A repository with one commit on main that accepts pushes over HTTP. Its .gustwork/config.yml
// gives the run one local check to pass before it may push.
git(root, "init", "-q", "--bare", "-b", "main", bare);
git(bare, "config", "http.receivepack", "true");
const seed = join(root, "seed");
git(root, "init", "-q", "-b", "main", seed);
writeFileSync(join(seed, "README.md"), "# demo\n");
mkdirSync(join(seed, ".gustwork"));
writeFileSync(join(seed, ".gustwork/config.yml"), "checks:\n  - name: notes\n    run: test -s NOTES.md\n");
git(seed, "add", "-A");
git(seed, "-c", "user.name=seed", "-c", "user.email=seed@example.test", "commit", "-q", "-m", "Initial commit");
git(seed, "push", "-q", bare, "main");

/** Installation tokens this server minted, with what they may do. */
const tokens = new Map();
const state = {
  /** Every request, as "METHOD path": what Gustwork really asks of a forge and a model server. */
  requests: [],
  /** Requests this server has no answer for. The driver fails on any. */
  unknown: [],
  /** Requests without a credential this server issued or was configured with. */
  unauthorized: [],
  tokensMinted: [],
  pulls: [],
  reviews: [],
  checks: [],
  /** Commits whose combined commit status was read. */
  statuses: [],
  chat: [],
  git: [],
};

const json = (res, code, body, headers = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers }).end(text);
};
const read = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
};
const refs = () => git(bare, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").split("\n").filter(Boolean).map((l) => l.split(" "));
const shaOf = (ref) => git(bare, "rev-parse", "--verify", "-q", `${ref}^{commit}`).trim();

/** True for the App's own JWT: signed by its key, issued by it, not expired. */
function appJwt(auth) {
  const [scheme, jwt] = auth.split(" ");
  const [head, body, sig] = (jwt ?? "").split(".");
  if (scheme !== "Bearer" || !sig) return false;
  try {
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const signed = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(appKey, Buffer.from(sig, "base64url"));
    return signed && String(claims.iss) === String(APP.id) && claims.exp * 1000 > Date.now();
  } catch {
    return false;
  }
}

/** The installation token a request carries ("Bearer", "token" or git's Basic x-access-token), if this server minted it. */
function installationToken(auth) {
  const [scheme, value] = auth.split(" ");
  let token = scheme === "Bearer" || scheme === "token" ? value : undefined;
  if (scheme === "Basic") {
    const [user, pass] = Buffer.from(value ?? "", "base64").toString("utf8").split(":");
    if (user === "x-access-token") token = pass;
  }
  const known = token ? tokens.get(token) : undefined;
  return known && known.expiresAt > Date.now() ? known : undefined;
}

/** Serves git smart HTTP by running git's own CGI program, like a real git host does. */
function gitBackend(req, res, url) {
  const child = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      ...(req.headers["content-length"] ? { CONTENT_LENGTH: req.headers["content-length"] } : {}),
      ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
      ...(req.headers["git-protocol"] ? { GIT_PROTOCOL: req.headers["git-protocol"] } : {}),
      REMOTE_USER: "gustwork",
      REMOTE_ADDR: req.socket.remoteAddress ?? "",
    },
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let sent = false;
  child.stdout.on("data", (chunk) => {
    if (sent) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    const headers = {};
    let status = 200;
    for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
      const i = line.indexOf(":");
      const key = line.slice(0, i).toLowerCase();
      const value = line.slice(i + 1).trim();
      if (key === "status") status = Number.parseInt(value, 10);
      else headers[key] = value;
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
    sent = true;
  });
  child.stderr.on("data", (d) => process.stderr.write(d));
  child.on("close", () => (sent ? res.end() : json(res, 500, { message: "git http-backend produced no response" })));
}

const repoJson = () => ({ id: 1, name: "demo", full_name: REPO, private: true, default_branch: "main", archived: false, disabled: false, html_url: `${ORIGIN}/${REPO}` });
const botUser = { id: 4243, login: BOT, type: "Bot" };

function pullJson(p) {
  const stat = git(bare, "diff", "--shortstat", `${p.base}...${p.head}`);
  const count = (what) => Number(new RegExp(`(\\d+) ${what}`).exec(stat)?.[1] ?? 0);
  return {
    number: p.number,
    title: p.title,
    body: p.body,
    draft: p.draft,
    state: p.state,
    merged: false,
    merged_at: null,
    closed_at: null,
    html_url: `${ORIGIN}/${REPO}/pull/${p.number}`,
    additions: count("insertion"),
    deletions: count("deletion"),
    user: botUser,
    base: { ref: p.base },
    head: { ref: p.head, sha: shaOf(p.head) },
  };
}

/** The GitHub REST API, as GitHub Enterprise Server serves it under /api/v3. Returns false for a request it has no answer for. */
async function github(req, res, url, api, auth) {
  const method = req.method;
  const unauthorized = () => {
    state.unauthorized.push(`${method} ${url.pathname}`);
    json(res, 401, { message: "Bad credentials" });
    return true;
  };

  // As the App itself (its JWT): who it is, where it is installed, and tokens for an installation.
  const asApp = api === "/app" || api.startsWith("/app/") || api === `/repos/${REPO}/installation`;
  if (asApp) {
    if (!appJwt(auth)) return unauthorized();
    if (method === "GET" && api === "/app") return json(res, 200, { id: APP.id, slug: APP.slug, name: "Gustwork (offline)", html_url: `${ORIGIN}/github-apps/${APP.slug}` }), true;
    if (method === "GET" && api === "/app/installations") return json(res, 200, [{ id: APP.installation, account: { login: "acme", type: "Organization" }, suspended_at: null }]), true;
    if (method === "GET" && api === `/repos/${REPO}/installation`) return json(res, 200, { id: APP.installation, account: { login: "acme" } }), true;
    if (method === "POST" && api === `/app/installations/${APP.installation}/access_tokens`) {
      const body = JSON.parse((await read(req)) || "{}");
      if (body.repositories && !(body.repositories.length === 1 && body.repositories[0] === "demo")) return json(res, 422, { message: "There is at least one repository that does not exist or is not accessible to the parent installation." }), true;
      const token = `ghs_stub${randomBytes(18).toString("hex")}`;
      const expiresAt = Date.now() + 3_600_000;
      tokens.set(token, { permissions: body.permissions ?? {}, expiresAt });
      state.tokensMinted.push({ repositories: body.repositories ?? null, permissions: body.permissions ?? null });
      return json(res, 201, { token, expires_at: new Date(expiresAt).toISOString(), permissions: body.permissions ?? {} }), true;
    }
    return false;
  }

  // Everything else takes an installation token.
  if (!installationToken(auth)) return unauthorized();
  const body = method === "POST" || method === "PATCH" ? JSON.parse((await read(req)) || "{}") : undefined;
  const repo = `/repos/${REPO}`;
  let m;

  if (method === "GET" && api === "/installation/repositories") return json(res, 200, { total_count: 1, repositories: [repoJson()] }), true;
  // The App's own account: its id is in the address commits are made with.
  if (method === "GET" && api === `/users/${encodeURIComponent(BOT)}`) return json(res, 200, botUser), true;
  if (method === "GET" && api === repo) return json(res, 200, repoJson()), true;
  // No ruleset covers any branch, so no check is required and every one counts.
  if (method === "GET" && api.startsWith(`${repo}/rules/branches/`)) return json(res, 200, []), true;
  if (method === "GET" && (m = new RegExp(`^${repo}/branches/(.+)$`).exec(api))) {
    const branch = decodeURIComponent(m[1]);
    const found = refs().find(([name]) => name === branch);
    return json(res, found ? 200 : 404, found ? { name: branch, commit: { sha: found[1] } } : { message: "Branch not found" }), true;
  }
  if (method === "GET" && (m = new RegExp(`^${repo}/commits/([^/]+)$`).exec(api))) {
    // Code search asks for a branch's commit as plain text (Accept: application/vnd.github.sha).
    const sha = shaOf(decodeURIComponent(m[1]));
    if ((req.headers.accept ?? "").includes("vnd.github.sha")) return res.writeHead(200, { "content-type": "application/vnd.github.sha" }).end(sha), true;
    return json(res, 200, { sha }), true;
  }
  if (method === "GET" && (m = new RegExp(`^${repo}/tarball/([0-9a-f]{40})$`).exec(api))) {
    // github.com redirects to codeload; a tarball straight from here is what the client ends up with either way.
    res.writeHead(200, { "content-type": "application/x-gzip" });
    const archive = spawn("git", ["archive", "--format=tar", `--prefix=acme-demo-${m[1].slice(0, 7)}/`, m[1]], { cwd: bare });
    archive.stdout.pipe(createGzip()).pipe(res);
    return true;
  }
  if (method === "GET" && (m = new RegExp(`^${repo}/contents/(.*)$`).exec(api))) {
    // Directory listings and files at a ref: repo blueprints (.gustwork/blueprints) and the like. The seed has none.
    const path = decodeURIComponent(m[1]);
    const ref = url.searchParams.get("ref") ?? "main";
    const type = spawnText("git", ["cat-file", "-t", `${ref}:${path}`]);
    if (type === "blob") {
      const content = execFileSync("git", ["show", `${ref}:${path}`], { cwd: bare });
      return json(res, 200, { type: "file", name: path.split("/").pop(), path, size: content.length, encoding: "base64", content: content.toString("base64") }), true;
    }
    if (type === "tree") {
      const entries = git(bare, "ls-tree", "-l", `${ref}:${path}`).split("\n").filter(Boolean).map((l) => {
        const [meta, name] = l.split("\t");
        const [, kind, , size] = meta.split(/\s+/);
        return { type: kind === "blob" ? "file" : "dir", name, path: `${path}/${name}`, size: Number(size) || 0 };
      });
      return json(res, 200, entries), true;
    }
    return json(res, 404, { message: "Not Found" }), true;
  }
  if (method === "GET" && (m = new RegExp(`^${repo}/commits/([0-9a-f]+)/check-runs$`).exec(api))) {
    state.checks.push(m[1]);
    const now = new Date().toISOString();
    return json(res, 200, { total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success", started_at: now, completed_at: now, output: { summary: null, text: null } }] }), true;
  }
  // GitHub Actions has run nothing here: the check run above comes from another CI system's App.
  if (method === "GET" && api === `${repo}/actions/runs`) return json(res, 200, { total_count: 0, workflow_runs: [] }), true;
  if (method === "GET" && (m = new RegExp(`^${repo}/commits/([0-9a-f]+)/status$`).exec(api))) {
    // The combined commit status, which CI outside GitHub Actions (Jenkins, CircleCI...) reports
    // through. This repository has none, so check runs alone decide.
    state.statuses.push(m[1]);
    return json(res, 200, { state: "pending", sha: m[1], total_count: 0, statuses: [] }), true;
  }
  if (api === `${repo}/pulls`) {
    if (method === "GET") {
      // ?head=owner:branch&state=open, as a run asks before it opens a second pull request for a branch.
      const head = url.searchParams.get("head")?.split(":").pop();
      return json(res, 200, state.pulls.filter((p) => p.state === "open" && (!head || p.head === head)).map(pullJson)), true;
    }
    if (method === "POST") {
      if (!refs().some(([name]) => name === body.head)) return json(res, 422, { message: "Validation Failed", errors: [{ field: "head", code: "invalid" }] }), true;
      const pull = { number: state.pulls.length + 1, state: "open", title: body.title, body: body.body, head: body.head, base: body.base, draft: body.draft === true };
      state.pulls.push(pull);
      return json(res, 201, pullJson(pull)), true;
    }
  }
  if ((m = new RegExp(`^${repo}/pulls/(\\d+)$`).exec(api))) {
    const pull = state.pulls.find((p) => p.number === Number(m[1]));
    if (!pull) return json(res, 404, { message: "Not Found" }), true;
    if (method === "GET") {
      if ((req.headers.accept ?? "").includes("vnd.github.diff")) return res.writeHead(200, { "content-type": "text/plain" }).end(git(bare, "diff", `${pull.base}...${pull.head}`)), true;
      return json(res, 200, pullJson(pull)), true;
    }
    if (method === "PATCH") {
      if (body.base) pull.base = body.base;
      if (body.state) pull.state = body.state;
      return json(res, 200, pullJson(pull)), true;
    }
  }
  if ((m = new RegExp(`^${repo}/pulls/(\\d+)/reviews$`).exec(api))) {
    const pr = Number(m[1]);
    if (method === "GET") return json(res, 200, state.reviews.filter((r) => r.pr === pr).map((r) => ({ id: r.id, user: botUser, state: "COMMENTED", body: r.body, commit_id: r.commit_id ?? null, submitted_at: r.submitted_at }))), true;
    if (method === "POST") {
      const review = { id: state.reviews.length + 1, pr, submitted_at: new Date().toISOString(), ...body };
      state.reviews.push(review);
      return json(res, 200, { id: review.id }), true;
    }
  }
  if (method === "GET" && (m = new RegExp(`^${repo}/pulls/(\\d+)/comments$`).exec(api))) {
    const comments = state.reviews.filter((r) => r.pr === Number(m[1])).flatMap((r) => (r.comments ?? []).map((c) => ({ user: botUser, body: c.body, path: c.path, line: c.line })));
    return json(res, 200, comments), true;
  }
  return false;
}

function spawnText(bin, args) {
  try {
    return execFileSync(bin, args, { cwd: bare, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const path = url.pathname;
  const auth = req.headers.authorization ?? "";
  const unknown = () => {
    state.unknown.push(`${req.method} ${path}${url.search}`);
    json(res, 404, { message: `stub has no ${req.method} ${path}` });
  };
  try {
    // For the driver, not part of either service.
    if (path === "/_health") return json(res, 200, { ok: true });
    if (path === "/_state") {
      const branches = refs().map(([name]) => name);
      const files = {};
      for (const b of branches) files[b] = git(bare, "ls-tree", "-r", "--name-only", b).split("\n").filter(Boolean);
      return json(res, 200, { ...state, branches, files, bot: BOT });
    }
    // File contents on a branch: /_file?ref=<branch>&path=<file>
    if (path === "/_file") return json(res, 200, { content: git(bare, "show", `${url.searchParams.get("ref")}:${url.searchParams.get("path")}`) });

    state.requests.push(`${req.method} ${path}`);

    // The model server.
    if (path.startsWith("/v1/")) {
      if (MODEL_KEY && auth !== `Bearer ${MODEL_KEY}`) {
        state.unauthorized.push(`${req.method} ${path}`);
        return json(res, 401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error" } });
      }
      if (req.method === "GET" && path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: MODEL, object: "model", owned_by: "stub" }] });
      if (req.method === "POST" && path === "/v1/chat/completions") {
        const body = JSON.parse(await read(req));
        const text = (role) => {
          const content = body.messages?.find((m) => m.role === role)?.content ?? "";
          return typeof content === "string" ? content : JSON.stringify(content);
        };
        const system = text("system");
        const user = text("user");
        // Reviewers send a system prompt and want JSON findings; the "agent" (a curl one-liner) sends none.
        const reviewer = /"findings"/.test(system);
        state.chat.push({ model: body.model, reviewer, system: system.slice(0, 80), user: user.slice(0, 80) });
        const content = reviewer
          ? '```json\n{"summary":"Reads fine.","findings":[{"file":"NOTES.md","line":1,"severity":"should_fix","title":"Say where the note came from","explanation":"The note does not say it was written without internet access."}]}\n```'
          : "Written by an agent that reached its model through the gateway, with no route to the internet.";
        const usage = { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 };
        return json(res, 200, { id: "chatcmpl-stub", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage });
      }
      return unknown();
    }

    if (path.startsWith("/api/v3/")) {
      if (!(await github(req, res, url, path.slice("/api/v3".length), auth))) unknown();
      return;
    }

    // Git over smart HTTP. Only the worker's git gateway holds a token; a sandbox never does.
    if (path.startsWith(`/${REPO}.git/`)) {
      if (!installationToken(auth)) {
        state.unauthorized.push(`${req.method} ${path}`);
        res.writeHead(401, { "www-authenticate": 'Basic realm="stub"', "content-length": "0" }).end();
        return;
      }
      state.git.push(`${req.method} ${path}${url.search}`);
      return gitBackend(req, res, url);
    }
    unknown();
  } catch (err) {
    console.error(err);
    state.unknown.push(`${req.method} ${path} (the stub failed: ${String(err).slice(0, 200)})`);
    if (!res.headersSent) json(res, 500, { message: String(err) });
    else res.destroy();
  }
});
server.listen(PORT, "0.0.0.0", () => console.log(`stubs listening on ${server.address().port}`));
