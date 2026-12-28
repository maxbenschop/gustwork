import { bitbucketKind, isRepoPath } from "@gustwork/core";
import { BitbucketCloudClient, BitbucketDataCenterClient, BitbucketError, type BitbucketClient } from "./client";
import { BitbucketCloudCodeHost, BitbucketCloudForge } from "./cloud";
import { BitbucketDataCenterCodeHost, BitbucketDataCenterForge } from "./datacenter";

/** A Bitbucket connection saved from the setup checklist, as stored (decrypted) in the database. */
export interface StoredBitbucket {
  webUrl: string;
  token: string;
  /** Bitbucket Cloud: the workspace the token is for. Empty on a connection made before setup asked for it. */
  workspace?: string;
}

export interface BitbucketConnection {
  /** Cloud or Data Center, from the address. */
  kind: "bitbucket" | "bitbucket-dc";
  /** Where the credentials came from, for messages: `.env` or the setup checklist. */
  source: "env" | "database";
  web: string;
  /** Bitbucket Cloud: the workspace the connection is for, "" when nobody named it. Data Center has none. */
  workspace: string;
  /** One client for the connection: it remembers who the token is. */
  client: BitbucketClient;
}

/**
 * Validates a Bitbucket address a person typed: http(s), no credentials, no query. Empty is
 * Bitbucket Cloud. Returns it without a trailing slash.
 */
export function bitbucketWebUrl(input: string | undefined): string {
  const raw = (input ?? "").trim() || "https://bitbucket.org";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" is not an address. Use the address people open Bitbucket at, for example https://bitbucket.example.com`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The Bitbucket address must start with https:// (or http://)");
  if (url.username || url.password || url.search || url.hash) throw new Error("The Bitbucket address must not hold a user name, a query or a fragment");
  if (bitbucketKind(url.origin) === "bitbucket") return "https://bitbucket.org";
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The Bitbucket Cloud workspace a person named: its ID ("acme"), or any address in it. Empty stays
 * empty; anything else throws, saying where to find the ID.
 */
export function bitbucketWorkspace(input: string | undefined): string {
  const raw = (input ?? "").trim();
  if (!raw) return "";
  const id = raw.replace(/^(https?:\/\/)?(www\.)?bitbucket\.org\/+/i, "").split("/")[0]!.toLowerCase();
  if (!isRepoPath("bitbucket", `${id}/x`)) throw new Error(`"${raw.slice(0, 100)}" is not a Bitbucket workspace. Use the part after bitbucket.org/ in its address: acme for https://bitbucket.org/acme`);
  return id;
}

/** A client for `web`: Bitbucket Cloud at bitbucket.org, Data Center anywhere else. */
export function bitbucketClient(web: string, token: string, fetchImpl?: typeof fetch): BitbucketClient {
  return bitbucketKind(web) === "bitbucket" ? new BitbucketCloudClient({ token, fetch: fetchImpl }) : new BitbucketDataCenterClient({ web, token, fetch: fetchImpl });
}

/** The forge for a connection's client. */
export const bitbucketForge = (client: BitbucketClient) => (client instanceof BitbucketCloudClient ? new BitbucketCloudForge(client) : new BitbucketDataCenterForge(client));

/**
 * The code search reader for a connection. Bitbucket Cloud lists repositories by workspace only: the
 * one the connection names, else those of `repos`, the repositories Gustwork already works in.
 */
export const bitbucketCodeHost = ({ client, workspace }: Pick<BitbucketConnection, "client" | "workspace">, repos: readonly string[] = []) =>
  client instanceof BitbucketCloudClient ? new BitbucketCloudCodeHost(client, workspace ? [workspace] : repos.map((r) => r.split("/")[0]!)) : new BitbucketDataCenterCodeHost(client);

/**
 * How Gustwork reaches Bitbucket, in order: `BITBUCKET_TOKEN` (with `BITBUCKET_WORKSPACE` for
 * Cloud, `BITBUCKET_URL` for Data Center) from the environment, then the connection saved from the
 * setup checklist. Null when neither is set. `cache` keeps one client per address, workspace and
 * token, so its answers are reused.
 */
export function resolveBitbucket(env: Record<string, string | undefined>, stored: StoredBitbucket | null, cache?: Map<string, BitbucketConnection>): BitbucketConnection | null {
  const found = env.BITBUCKET_TOKEN
    ? { source: "env" as const, web: bitbucketWebUrl(env.BITBUCKET_URL), token: env.BITBUCKET_TOKEN, workspace: env.BITBUCKET_WORKSPACE }
    : stored
      ? { source: "database" as const, web: bitbucketWebUrl(stored.webUrl), token: stored.token, workspace: stored.workspace }
      : null;
  if (!found) return null;
  const kind = bitbucketKind(found.web);
  const workspace = kind === "bitbucket" ? bitbucketWorkspace(found.workspace) : "";
  const key = `${found.source}|${found.web}|${workspace}|${found.token.length}|${found.token.slice(-12)}`;
  let conn = cache?.get(key);
  if (!conn) {
    conn = { kind, source: found.source, web: found.web, workspace, client: bitbucketClient(found.web, found.token) };
    if (cache) {
      cache.clear();
      cache.set(key, conn);
    }
  }
  return conn;
}

/** What a token is, read from Bitbucket when it is connected, so setup can say what is wrong with it. */
export interface BitbucketTokenCheck {
  kind: "bitbucket" | "bitbucket-dc";
  /** The account the token acts as. */
  username: string;
  /** Scopes of a Cloud access token, when Bitbucket says. */
  scopes: string[] | null;
  /** Data Center's version, e.g. "9.4.2". */
  version: string | null;
}

/** Scopes a Bitbucket Cloud access token needs: read and write code and pull requests, add webhooks. */
export const CLOUD_SCOPES = ["repository:write", "pullrequest:write", "webhook"] as const;

/**
 * Asks Bitbucket who the token is and, on Cloud, whether it can list the repositories of `workspace`.
 * Throws a sentence a person can act on when the token, address or workspace is wrong.
 */
export async function checkBitbucketToken(client: BitbucketClient, workspace = ""): Promise<BitbucketTokenCheck> {
  const reach = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (/\b401\b/.test(message)) return new Error("Bitbucket rejected the token. Check that it was copied whole and has not expired.");
    if (/\b403\b/.test(message)) return new Error("Bitbucket refused the token. Check its scopes (Cloud) or permissions (Data Center).");
    return new Error(`Couldn't reach Bitbucket at ${client.web}: ${message.slice(0, 200)}`);
  };
  if (client instanceof BitbucketCloudClient) {
    const res = await client.request("GET", "/user").catch((err: unknown) => {
      throw reach(err);
    });
    // 403: only a workspace access token can have the `account` scope that this asks for. Bitbucket knew the token, so it works.
    if (!res.ok && res.status !== 403) throw reach(new Error(String(res.status)));
    const scopes = res.headers.get("x-oauth-scopes")?.split(/[ ,]+/).filter(Boolean) ?? null;
    const user = res.ok ? ((await res.json()) as { display_name?: string; nickname?: string; username?: string }) : null;
    const missing = scopes ? CLOUD_SCOPES.filter((s) => !scopes.some((have) => have === s || have === s.replace(":write", ":admin") || (s === "webhook" && have === "repository:admin"))) : [];
    if (missing.length) throw new Error(`The token needs the scopes ${CLOUD_SCOPES.join(", ")} (it is missing ${missing.join(", ")}). Create one with them and try again.`);
    if (workspace)
      await client.json("", "GET", `/repositories/${encodeURIComponent(workspace)}?pagelen=1`).catch((err: unknown) => {
        if (err instanceof BitbucketError && err.status === 404) throw new Error(`Bitbucket has no workspace called "${workspace}", or this token can't see it. Use the part after bitbucket.org/ in its address.`);
        throw reach(err);
      });
    return { kind: "bitbucket", username: user?.nickname || user?.username || user?.display_name || "access token", scopes, version: null };
  }
  let props: { displayName?: string; version?: string };
  let name: string | null;
  try {
    const res = await client.request("GET", "/application-properties");
    if (!res.ok) throw await client.failure("", res, "Bitbucket GET /application-properties");
    name = res.headers.get("x-ausername");
    props = (await res.json()) as typeof props;
  } catch (err) {
    throw reach(err);
  }
  if (props.displayName !== "Bitbucket" || !props.version) throw new Error(`${client.web} didn't answer like Bitbucket Data Center. Check the address.`);
  if (!name) throw new Error("Bitbucket accepted the request but not as the token: check that it was copied whole.");
  return { kind: "bitbucket-dc", username: name, scopes: null, version: props.version };
}
