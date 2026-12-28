/**
 * GitHub's App manifest flow (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
 * Gustwork posts a manifest to GitHub, the person confirms there, GitHub redirects
 * back with a one-time code, and Gustwork exchanges the code for the App's id,
 * private key and secrets. Used by the setup checklist in the web app and by
 * `pnpm github:app`.
 */
import type { GitHubApp, InstallationScope } from "./auth";

/** github.com, or a GitHub Enterprise Server base URL. */
export interface GitHubUrls {
  web: string;
  api: string;
}

export const GITHUB_DOT_COM: GitHubUrls = { web: "https://github.com", api: "https://api.github.com" };

/**
 * Normalizes what a person types for GitHub Enterprise Server ("ghe.acme.com",
 * "https://ghe.acme.com/") into its web and API URLs. Empty means github.com.
 */
export function githubUrls(input?: string | null): GitHubUrls {
  const raw = (input ?? "").trim();
  if (!raw) return GITHUB_DOT_COM;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new Error(`"${raw}" isn't a URL. Enter your GitHub Enterprise Server address, like https://github.acme.com.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The GitHub Enterprise Server address must start with https://");
  if (url.hostname === "github.com" || url.hostname === "www.github.com") return GITHUB_DOT_COM;
  const web = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  return { web, api: `${web}/api/v3` };
}

export interface ManifestOptions {
  /** Gustwork's public base URL, e.g. https://gustwork.acme.com (GUSTWORK_URL). */
  gustworkUrl: string;
  /** App names are unique across GitHub. */
  name: string;
  /** Where GitHub sends the person back with the code. */
  redirectPath?: string;
  /** Where GitHub sends the person after they install the App. */
  setupPath?: string;
  /** Whether to give the App a webhook: `likelyUnreachableFromGitHub`'s answer. Unset: `unreachableFromGitHub`'s. */
  webhook?: boolean;
}

/**
 * The App's permissions: what installation tokens ask for (TOKEN_PERMISSIONS, READ_ONLY_PERMISSIONS,
 * ISSUE_PERMISSIONS), plus deployments to follow merged PRs to their deploys (docs/deploys.md).
 */
export const APP_PERMISSIONS = { contents: "write", pull_requests: "write", issues: "write", checks: "read", statuses: "read", actions: "read", deployments: "read", metadata: "read" } as const;

/**
 * The webhook events the receiver at /api/webhooks/github handles: automatic reviews and merges
 * (pull_request), work started from issues (issues, issue_comment), the code index (push,
 * repository) and deploys of merged PRs (deployment_status).
 */
export const APP_EVENTS = ["pull_request", "issues", "issue_comment", "push", "repository", "deployment_status"] as const;

const BASE_MANIFEST = {
  description:
    "Background coding agents: clones repositories, pushes gustwork/ branches, opens draft pull requests, reads CI, posts reviews, and starts work from labelled issues and /gustwork comments. Follows merged pull requests to their deploys.",
  public: false,
  default_permissions: APP_PERMISSIONS,
};

/**
 * True when an IP address is one GitHub can't connect to: loopback, private (RFC 1918, IPv6 unique
 * local), link-local, shared address space (100.64.0.0/10: Tailscale and carrier-grade NAT) or
 * unspecified. False for anything else, a name included.
 */
export function nonPublicAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return nonPublicAddress(mapped[1]!);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 0 || x === 10 || x === 127 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168);
  }
  if (!a.includes(":")) return false;
  return a === "::" || a === "::1" || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

/**
 * True when GitHub can't deliver webhooks to this address, from the address alone: localhost, names
 * that only exist on a local network, and non-public IP addresses (`nonPublicAddress`). "Add webhook"
 * refuses these. A name can still lead nowhere GitHub can reach; `likelyUnreachableFromGitHub` also
 * looks it up.
 */
export function unreachableFromGitHub(gustworkUrl: string): boolean {
  const host = hostOf(gustworkUrl);
  if (host === null) return true;
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa") || nonPublicAddress(host);
}

/**
 * The guess made when the App is created (HALL-157): whether to leave its webhook off and start by
 * polling. Besides `unreachableFromGitHub`, a Tailscale name (`*.ts.net`) and a name that resolves
 * here only to non-public addresses (a VPN, split-horizon DNS) count as unreachable. It is only a
 * guess either way: Tailscale Funnel makes a ts.net name public, and polling covers any webhook
 * whose deliveries fail (apps/web/lib/github-poll.ts), so "Add webhook" still accepts these names.
 */
export async function likelyUnreachableFromGitHub(gustworkUrl: string, lookup: (host: string) => Promise<string[]> = lookupAll): Promise<boolean> {
  if (unreachableFromGitHub(gustworkUrl)) return true;
  const host = hostOf(gustworkUrl)!;
  if (host === "ts.net" || host.endsWith(".ts.net")) return true;
  if (host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  try {
    const addresses = await lookup(host);
    return addresses.length > 0 && addresses.every(nonPublicAddress);
  } catch {
    // This server can't look its own name up: no better guess than the name, and polling covers a wrong one.
    return false;
  }
}

async function lookupAll(host: string): Promise<string[]> {
  const { lookup } = await import("node:dns/promises");
  return (await lookup(host, { all: true })).map((r) => r.address);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return null;
  }
}

/**
 * The manifest Gustwork's App is created from. When GitHub can reach Gustwork, the App gets one active
 * webhook (/api/webhooks/github) for the events above, and GitHub issues its secret with the App.
 * Otherwise it is created without one; webhooks can be added on GitHub later.
 */
export function appManifest(opts: ManifestOptions): Record<string, unknown> {
  const base = opts.gustworkUrl.replace(/\/+$/, "");
  const webhook = opts.webhook ?? !unreachableFromGitHub(base);
  const hook = !webhook ? { default_events: [] as string[] } : { hook_attributes: { url: `${base}/api/webhooks/github`, active: true }, default_events: [...APP_EVENTS] };
  return {
    ...BASE_MANIFEST,
    ...hook,
    name: opts.name.slice(0, 34),
    url: base,
    redirect_url: `${base}${opts.redirectPath ?? "/admin/setup/github/callback"}`,
    setup_url: `${base}${opts.setupPath ?? "/admin/setup/github/installed"}`,
    setup_on_update: true,
    // "Sign in with GitHub" and "Link GitHub" (docs/sign-in.md): the App's user authorization returns here.
    callback_urls: [`${base}/auth/github/callback`],
    request_oauth_on_install: false,
  };
}

/** The page the manifest is posted to: the person's account, or an organization they administer. */
export function appCreationUrl(urls: GitHubUrls, org?: string | null, state?: string): string {
  const o = (org ?? "").trim();
  if (o && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(o)) throw new Error(`"${o}" isn't a GitHub organization name.`);
  const path = o ? `/organizations/${encodeURIComponent(o)}/settings/apps/new` : "/settings/apps/new";
  return `${urls.web}${path}${state ? `?state=${encodeURIComponent(state)}` : ""}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A page that posts the manifest to GitHub straight away (GitHub only accepts it as a form post).
 * `nonce` is the one in the page's Content-Security-Policy, when it is served with one.
 */
export function manifestFormHtml(action: string, manifest: Record<string, unknown>, appName: string, nonce?: string | null): string {
  return `<!doctype html><meta charset="utf-8"><title>Creating the Gustwork GitHub App</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;color:#1a1b25}button{font:inherit;padding:6px 14px}</style>
<form method="post" action="${esc(action)}">
<input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}">
<p>Sending you to GitHub to create the App “${esc(appName)}”. Confirm there and you'll come straight back.</p>
<button>Continue to GitHub</button></form>
<script${nonce ? ` nonce="${esc(nonce)}"` : ""}>document.forms[0].submit()</script>`;
}

/** What GitHub returns for a manifest code. Secrets in here must be encrypted before storing. */
export interface CreatedApp {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  owner: string;
  clientId: string | null;
  clientSecret: string | null;
  privateKey: string;
  webhookSecret: string | null;
}

/** Exchanges the one-time code from the redirect for the new App's credentials. The code expires after an hour. */
export async function convertManifestCode(code: string, urls: GitHubUrls = GITHUB_DOT_COM, fetchImpl: typeof fetch = fetch): Promise<CreatedApp> {
  if (!/^[\w-]{1,200}$/.test(code)) throw new Error("GitHub sent back an invalid code. Start again from the setup page.");
  const res = await fetchImpl(`${urls.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (res.status === 404 || res.status === 422) throw new Error("GitHub didn't accept the code: it may have expired or been used already. Start again from the setup page.");
  if (!res.ok) throw new Error(`GitHub refused to create the App: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const a = (await res.json()) as {
    id: number;
    slug: string;
    name: string;
    html_url: string;
    owner?: { login?: string } | null;
    client_id?: string | null;
    client_secret?: string | null;
    pem: string;
    webhook_secret?: string | null;
  };
  return {
    id: a.id,
    slug: a.slug,
    name: a.name,
    htmlUrl: a.html_url,
    owner: a.owner?.login ?? "",
    clientId: a.client_id ?? null,
    clientSecret: a.client_secret ?? null,
    privateKey: a.pem,
    webhookSecret: a.webhook_secret ?? null,
  };
}

/** Where a person installs the App on repositories (or changes which ones). */
export const installAppUrl = (htmlUrl: string) => `${htmlUrl.replace(/\/+$/, "")}/installations/new`;

export interface InstalledRepo {
  fullName: string;
  defaultBranch: string;
  private: boolean;
}

/**
 * Every repository the App is installed on, across all its installations.
 * Mints a short-lived, read-only installation token per installation to list them.
 */
export async function installedRepositories(app: GitHubApp, limit = 500, scope?: InstallationScope): Promise<InstalledRepo[]> {
  // Scoped (hosted): only the organization's own installations, never a listing of everyone's.
  const installations = scope ? (await scope()).map((id) => ({ id })) : ((await app.request("GET", "/app/installations?per_page=100")) as { id: number }[]);
  const out: InstalledRepo[] = [];
  for (const inst of installations) {
    const { token } = (await app.request("POST", `/app/installations/${inst.id}/access_tokens`, { permissions: { metadata: "read" } })) as { token: string };
    for (let page = 1; out.length < limit && page <= 10; page++) {
      const res = (await app.request("GET", `/installation/repositories?per_page=100&page=${page}`, undefined, token)) as {
        repositories: { full_name: string; default_branch: string; private: boolean }[];
      };
      out.push(...res.repositories.map((r) => ({ fullName: r.full_name, defaultBranch: r.default_branch, private: r.private })));
      if (res.repositories.length < 100) break;
    }
  }
  return out.sort((a, b) => a.fullName.localeCompare(b.fullName)).slice(0, limit);
}

/**
 * Gives an App created without a webhook (HALL-148) its webhook URL and secret, through
 * `PATCH /app/hook/config`. GitHub's API can't tick "Active" or subscribe the App to events: the
 * person does that on the App's settings page (`appSettingsUrl`). Returns the App's settings page.
 */
export async function setAppWebhook(app: Pick<GitHubApp, "request">, opts: { gustworkUrl: string; secret: string; web: string }): Promise<string> {
  const url = `${opts.gustworkUrl.replace(/\/+$/, "")}/api/webhooks/github`;
  await app.request("PATCH", "/app/hook/config", { url, secret: opts.secret, content_type: "json", insecure_ssl: "0" });
  const me = (await app.request("GET", "/app")) as { slug?: string; owner?: { login?: string; type?: string } | null };
  return appSettingsUrl(opts.web, me.slug ?? "", me.owner?.type === "Organization" ? me.owner.login ?? null : null);
}

/** The App's settings page on GitHub: under the organization that owns it, or the person's own settings. */
export function appSettingsUrl(web: string, slug: string, org: string | null): string {
  const base = web.replace(/\/+$/, "");
  const app = encodeURIComponent(slug);
  return org ? `${base}/organizations/${encodeURIComponent(org)}/settings/apps/${app}` : `${base}/settings/apps/${app}`;
}
