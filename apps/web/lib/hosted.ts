import { isHosted } from "@gustwork/db";

/**
 * Hosted addresses (docs/hosted.md). Organizations live at `<slug>.<GUSTWORK_HOSTED_DOMAIN>`; the
 * bare domain serves sign-up and nothing else. No server-only imports: proxy.ts uses this too.
 */

export const hostedDomain = () =>
  (process.env.GUSTWORK_HOSTED_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");

const hostName = (host: string | null | undefined) => (host ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

/** The bare hosted domain, where people sign up (only on hosted). */
export function isSignUpHost(host: string | null | undefined): boolean {
  const domain = hostedDomain();
  return isHosted() && Boolean(domain) && hostName(host) === domain;
}

/**
 * Where GitHub sends the browser back after the GitHub App's user authorization (HALL-56, and
 * HALL-50's installation claim). One fixed address on the bare domain, because a GitHub App's
 * callback URLs can't name every organization's host; it only forwards to the organization the
 * `state` names (`githubRelayTarget`), which checks everything itself.
 */
export const GITHUB_RELAY_PATH = "/github/callback";

/** The source of the code this server runs (AGPL), public on every hosted address (HALL-54). */
export const SOURCE_PATH = "/source";

/** Paths the sign-up host serves. */
/**
 * The hosted GitHub App's one webhook URL, on the bare domain (HALL-50). Deliveries are routed to
 * an organization by their `installation.id` (app/api/webhooks/github/route.ts), never by host.
 */
export const GITHUB_WEBHOOK_PATH = "/api/webhooks/github";

export const SIGN_UP_PATHS = ["/sign-up", GITHUB_RELAY_PATH, SOURCE_PATH, GITHUB_WEBHOOK_PATH];
export const isSignUpPath = (path: string) => SIGN_UP_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

/**
 * The sign-up host's own address, from configuration only, never from the request: forwarded
 * headers a client can set must not decide where a verification link points or which address an
 * organization stores. `https://<GUSTWORK_HOSTED_DOMAIN>`, unless GUSTWORK_URL names that same host,
 * in which case its scheme and port are kept (`http://gustwork.localhost:3000` for local work).
 */
export function signUpBaseUrl(): string {
  const domain = hostedDomain();
  const configured = (process.env.GUSTWORK_URL ?? "").trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if ((url.protocol === "https:" || url.protocol === "http:") && hostName(url.hostname) === domain) return `${url.protocol}//${url.host}`;
    } catch {
      // Not a URL: fall through to https on the hosted domain.
    }
  }
  return `https://${domain}`;
}

/**
 * An organization's own address, from the sign-up host's: same scheme and port, host
 * `<slug>.<domain>`. `https://gustwork.example:8443` → `https://acme.gustwork.example:8443`.
 */
export function organizationUrl(signUpBase: string, slug: string): string {
  const url = new URL(signUpBase);
  url.hostname = `${slug}.${hostedDomain()}`;
  return `${url.protocol}//${url.host}`;
}

/** The organization's own page that finishes a GitHub user authorization (app/(app)/admin/setup/trial/callback). */
export const TRIAL_CALLBACK_PATH = "/admin/setup/trial/callback";

/**
 * `<slug>.<random>` (the trial), or `<slug>.<flow>.<random>` for HALL-50's installation claim:
 * the organization to forward to, which of its pages finishes the round trip, then the secret
 * only that page can check.
 */
const RELAY_STATE = /^([a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9]))\.(?:([ca])\.)?([A-Za-z0-9_-]{20,100})$/;

/** The organization pages that finish each kind of GitHub round trip. */
export const CLAIM_CALLBACK_PATH = "/admin/setup/github/claim";
export const APPROVE_CALLBACK_PATH = "/github/approve/callback";
const RELAY_PATHS = { trial: TRIAL_CALLBACK_PATH, c: CLAIM_CALLBACK_PATH, a: APPROVE_CALLBACK_PATH } as const;
export type RelayFlow = "c" | "a";

/** The `state` for a GitHub round trip started by the organization at `slug`: the trial, or (`flow`) connecting or approving an installation. */
export const relayState = (slug: string, secret: string, flow?: RelayFlow) => (flow ? `${slug}.${flow}.${secret}` : `${slug}.${secret}`);

/** The secret part of a relayed state, or null when it isn't one. */
export function relaySecret(state: string | null, flow: RelayFlow): string | null {
  const m = RELAY_STATE.exec(state ?? "");
  return m && m[2] === flow ? m[3]! : null;
}

/**
 * Where the bare domain forwards GitHub's redirect: the page on the organization's own host that
 * finishes this kind of round trip, with GitHub's query string unchanged. Null when `state`
 * doesn't name an organization in the expected form. The target is always under
 * GUSTWORK_HOSTED_DOMAIN, so this can't be used to send people elsewhere.
 */
export function githubRelayTarget(search: URLSearchParams): string | null {
  const m = RELAY_STATE.exec(search.get("state") ?? "");
  if (!m || !hostedDomain()) return null;
  const url = new URL(RELAY_PATHS[(m[2] as RelayFlow | undefined) ?? "trial"], organizationUrl(signUpBaseUrl(), m[1]!));
  // installation_id and setup_action: GitHub's redirect after installing the App (HALL-50). Not trusted there either.
  for (const key of ["code", "state", "error", "error_description", "installation_id", "setup_action"]) {
    const v = search.get(key);
    if (v !== null) url.searchParams.set(key, v.slice(0, 500));
  }
  return url.toString();
}

/**
 * Regions (docs/hosted.md section 6). Each region is a whole deployment with its own database and
 * workers; this one is GUSTWORK_REGION (default `eu`). GUSTWORK_REGIONS lists every region's sign-up
 * address, `eu=https://gustwork.example,us=https://us.gustwork.example`, so the sign-up form can offer
 * them and send a new organization to its region's deployment. Unset: only this region.
 */
export const thisRegion = () => process.env.GUSTWORK_REGION?.trim().toLowerCase() || "eu";

export interface Region {
  id: string;
  /** That deployment's sign-up host, `https://<its GUSTWORK_HOSTED_DOMAIN>`. */
  url: string;
}

const REGION_ID = /^[a-z][a-z0-9-]{1,19}$/;

export function signUpRegions(raw = process.env.GUSTWORK_REGIONS): Region[] {
  const out: Region[] = [];
  for (const part of (raw ?? "").split(",")) {
    const [id, url] = part.split("=").map((x) => x?.trim() ?? "");
    if (!id || !url || !REGION_ID.test(id.toLowerCase()) || out.some((r) => r.id === id.toLowerCase())) continue;
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && /(^|\.)localhost$/.test(u.hostname))) continue;
      out.push({ id: id.toLowerCase(), url: `${u.protocol}//${u.host}` });
    } catch {
      // Not a URL: skip it.
    }
  }
  const here = thisRegion();
  if (!out.some((r) => r.id === here)) out.unshift({ id: here, url: signUpBaseUrl() });
  return out;
}

/**
 * Where to send a sign-up for `region`: null when it is this deployment's region, the other
 * region's sign-up page when it is another listed one, and undefined for a region that isn't
 * listed. Only the organization's name and address go along in the query; the person's name and
 * email stay out of the URL so they don't land in the other deployment's or a proxy's access logs.
 */
const CARRIED = ["orgName", "slug"] as const;
export function regionSignUpUrl(region: string, values: Record<string, string>, regions = signUpRegions()): string | null | undefined {
  const id = region.trim().toLowerCase() || thisRegion();
  if (id === thisRegion()) return null;
  const r = regions.find((x) => x.id === id);
  if (!r) return undefined;
  const q = new URLSearchParams(CARRIED.flatMap((k) => (values[k] ? [[k, values[k]]] : [])));
  return `${r.url}/sign-up${q.size ? `?${q}` : ""}`;
}
