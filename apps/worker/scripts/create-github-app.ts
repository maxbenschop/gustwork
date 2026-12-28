/**
 * Creates Gustwork's GitHub App from the terminal, for installs that keep it in
 * .env. Most people use Admin → Setup in the web app instead, which stores the
 * App encrypted in the database. Same manifest (packages/forge-github/src/manifest.ts),
 * then saves the private key and prints the settings for .env. Run with
 * `pnpm github:app` (add `--org <name>` to create it under an organization,
 * `--name <name>` to choose its name, and `--url <where Gustwork is reachable>`
 * to have GitHub send it pull request, issue, issue comment, push and
 * deployment status webhooks: automatic reviews, work from issues, the code
 * index and deploys of merged PRs).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { APP_EVENTS, appCreationUrl, appManifest, convertManifestCode, installAppUrl, manifestFormHtml, likelyUnreachableFromGitHub } from "@gustwork/forge-github";

const { values } = parseArgs({ options: { org: { type: "string" }, name: { type: "string" }, url: { type: "string" } } });
const root = resolve(import.meta.dirname, "../../..");
const urls = {
  web: (process.env.GITHUB_URL || "https://github.com").replace(/\/+$/, ""),
  api: (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
};
const keyPath = resolve(root, "github-app.private-key.pem");
const state = randomBytes(16).toString("hex");
// App names are unique across GitHub.
const name = values.name ?? `Gustwork ${randomBytes(2).toString("hex")}`;
const target = appCreationUrl(urls, values.org, state);

// Webhooks need an address GitHub can reach. Without one the App is created without them; they can be added later.
const gustworkUrl = (values.url || process.env.GUSTWORK_URL || "").replace(/\/+$/, "");
const webhooks = Boolean(gustworkUrl) && !(await likelyUnreachableFromGitHub(gustworkUrl));
const hook = webhooks ? { hook_attributes: { url: `${gustworkUrl}/api/webhooks/github`, active: true }, default_events: [...APP_EVENTS] } : {};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const port = (server.address() as AddressInfo).port;
  if (url.pathname === "/") {
    // A local server can't receive webhooks or install callbacks: the redirect comes here, webhooks go to --url.
    const { hook_attributes: _hook, setup_url: _setup, setup_on_update: _update, ...local } = appManifest({ gustworkUrl: `http://127.0.0.1:${port}`, name, redirectPath: "/callback" });
    const manifest = { ...local, ...hook };
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(manifestFormHtml(target, manifest, name));
    return;
  }
  if (url.pathname !== "/callback") return void res.writeHead(404).end();
  if (url.searchParams.get("state") !== state) return void res.writeHead(400).end("state mismatch");
  const code = url.searchParams.get("code");
  if (!code) return void res.writeHead(400).end("missing code");

  let app: Awaited<ReturnType<typeof convertManifestCode>>;
  try {
    app = await convertManifestCode(code, urls);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.writeHead(502).end(msg);
    console.error(msg);
    process.exit(1);
  }
  writeFileSync(keyPath, app.privateKey, { mode: 0o600 });
  const install = installAppUrl(app.htmlUrl);
  res.writeHead(302, { location: install }).end();

  console.log(`\nCreated ${app.htmlUrl}\nPrivate key saved to ${keyPath} (keep it secret; it is gitignored).\n`);
  console.log("Add to .env:\n");
  console.log(`GITHUB_APP_ID=${app.id}`);
  console.log(`GITHUB_APP_PRIVATE_KEY_PATH=${keyPath}`);
  if (webhooks && app.webhookSecret) console.log(`GITHUB_WEBHOOK_SECRET=${app.webhookSecret}`);
  console.log(`\nWith docker compose, the worker can't read that path; use the key inline instead:`);
  console.log(`  printf 'GITHUB_APP_PRIVATE_KEY=%s\\n' "$(awk 'NF {printf "%s\\\\n", $0}' ${keyPath})" >> .env`);
  console.log(`\nThen install the App on the repositories Gustwork may work on: ${install}`);
  if (!webhooks || !app.webhookSecret) {
    console.log(`\nAutomatic reviews and issue triggers need a webhook. In the App's settings (${app.htmlUrl}), set the webhook URL to`);
    console.log("<where Gustwork is reachable>/api/webhooks/github, choose a secret, subscribe to the \"Pull request\", \"Issues\", \"Issue comment\", \"Push\" and \"Repository\" events,");
    console.log("and add the secret to .env as GITHUB_WEBHOOK_SECRET.");
  }
  console.log("Remove GITHUB_TOKEN from .env once the App works.");
  server.close();
});

server.listen(0, "127.0.0.1", () => {
  const start = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  console.log(`Creating a GitHub App named "${name}"${values.org ? ` in ${values.org}` : ""}. Opening ${start}`);
  console.log("If no browser opens, visit that address yourself.");
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(opener, [start], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
});
