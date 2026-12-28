import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";

/**
 * The address rule for hosted Gustwork (docs/hosted.md section 3): tenants choose URLs that our
 * own servers then request (model base URLs, MCP servers, OIDC issuers, Slack webhooks) and
 * hosts their sandboxes reach through the proxy. None of them may lead to an address on our own
 * network. Self-hosted installs don't use this: there a model on `localhost` is normal.
 *
 * This file is imported by the web app as `@gustwork/egress/guard`, so it must not import the
 * proxy or the gateways.
 */

const v4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, where cloud metadata services live
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) {
  v4.addSubnet(net, prefix, "ipv4");
}

const v6 = new BlockList();
for (const [net, prefix] of [
  ["::", 96], // unspecified, loopback and the old IPv4-compatible addresses
  ["64:ff9b::", 96], // NAT64: an IPv4 address in disguise
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4: an IPv4 address in disguise
  ["fc00::", 7], // unique local (fd00:ec2::254 is a metadata service)
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local
  ["ff00::", 8], // multicast
] as const) {
  v6.addSubnet(net, prefix, "ipv6");
}

/** The 16-bit groups of an IPv6 address, or undefined when it isn't one. */
function groups(ip: string): number[] | undefined {
  let s = ip;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number];
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array.from({ length: halves.length === 1 ? 0 : missing }, () => "0"), ...tail].map((g) => parseInt(g, 16));
  return all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff) ? undefined : all;
}

const REFUSED = "a private, loopback, link-local or metadata address";

/** Why a request to this IP address is refused, or null when it is a public address. Anything that isn't an IP address is refused. */
export function addressProblem(ip: string): string | null {
  const address = ip.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  const family = isIP(address);
  if (family === 4) return v4.check(address, "ipv4") ? REFUSED : null;
  if (family !== 6) return "not an IP address";
  const g = groups(address);
  if (!g) return "not an IP address";
  // ::ffff:a.b.c.d is the IPv4 address a.b.c.d to the operating system.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return v4.check(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`, "ipv4") ? REFUSED : null;
  }
  return v6.check(address, "ipv6") ? REFUSED : null;
}

/**
 * A request that was not made because of where it would have gone. The message names the host
 * the tenant gave, never the address it resolved to: an error text must not tell a tenant what
 * our resolver answers for a name.
 */
export class BlockedAddressError extends Error {
  readonly code = "GUSTWORK_BLOCKED_ADDRESS";
  constructor(
    readonly host: string,
    why = `it is, or resolves to, ${REFUSED}`,
  ) {
    super(`${host} is not allowed: ${why}.`);
    this.name = "BlockedAddressError";
  }
}

/** The BlockedAddressError behind a failed request (fetch wraps it as the cause of "fetch failed"), if any. */
export function blockedAddress(err: unknown): BlockedAddressError | undefined {
  for (let e = err, depth = 0; e && depth < 6; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof BlockedAddressError) return e;
  }
  return undefined;
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

/** Resolves a host name to every address it has. Tests inject one. */
export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * The addresses of `host`, each checked. Throws BlockedAddressError when the host is a refused
 * address, or a name with any refused address among its answers (a name that answers both a
 * public and a private address is refused: the caller would pick one, the attacker the other).
 * Connect to an address this returns, not to the name, so a second DNS answer cannot differ.
 */
export async function resolvePublic(host: string, opts: { lookup?: Lookup } = {}): Promise<Resolved[]> {
  const name = host.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const literal = isIP(name.replace(/%.*$/, ""));
  if (literal) {
    if (addressProblem(name)) throw new BlockedAddressError(host);
    return [{ address: name, family: literal as 4 | 6 }];
  }
  const answers = await (opts.lookup ?? systemLookup)(name);
  if (!answers.length) throw Object.assign(new Error(`${host} has no address`), { code: "ENOTFOUND" });
  for (const a of answers) if (addressProblem(a.address)) throw new BlockedAddressError(host);
  return answers.map((a) => ({ address: a.address, family: isIP(a.address) as 4 | 6 }));
}

type Connector = buildConnector.connector;

/**
 * A `fetch` for URLs a tenant chose. https only; the host is resolved and checked with
 * `resolvePublic`, and the connection goes to the address that was checked, with TLS verified
 * against the name. The check sits where connections are made, so it holds for every redirect
 * a response sends us to as well. A refusal rejects with the BlockedAddressError itself.
 */
export function guardedFetch(opts: { lookup?: Lookup; connect?: Connector } = {}): typeof fetch {
  const base = opts.connect ?? buildConnector({ timeout: 10_000 });
  const connect: Connector = (o, callback) => {
    if (o.protocol !== "https:") return callback(new BlockedAddressError(o.hostname, "only https:// addresses are allowed"), null);
    resolvePublic(o.hostname, opts).then(
      ([first]) => {
        const host = o.hostname.replace(/^\[(.*)\]$/, "$1");
        // The certificate must be the name's, not the address's.
        base({ ...o, hostname: first!.address, servername: o.servername || (isIP(host) ? undefined : host) }, callback);
      },
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), null),
    );
  };
  const dispatcher = new Agent({ connect });
  const guarded = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    let url: string | URL;
    let options: Record<string, unknown> = { ...init };
    if (typeof input === "string" || input instanceof URL) url = input;
    else {
      url = input.url;
      options = { method: input.method, headers: input.headers, signal: input.signal, redirect: input.redirect, ...(input.body ? { body: input.body, duplex: "half" } : {}), ...init };
    }
    try {
      return (await undiciFetch(url, { ...options, dispatcher } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    } catch (err) {
      throw blockedAddress(err) ?? err;
    }
  };
  return guarded as typeof fetch;
}

let shared: typeof fetch | undefined;

/** Whether this process is hosted Gustwork. Read on every call, so it follows the environment as tests set it. */
const hosted = (env: Record<string, string | undefined> = process.env) => env.GUSTWORK_HOSTED === "1";

/**
 * The `fetch` for every request to a URL a tenant supplied. On hosted Gustwork (GUSTWORK_HOSTED=1)
 * it is `guardedFetch`; on a self-hosted install it is the plain `fetch`, as before.
 */
export const tenantFetch: typeof fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  hosted() ? (shared ??= guardedFetch())(input, init) : fetch(input, init)) as typeof fetch;

/**
 * For the moment a tenant saves a URL on hosted Gustwork: what is wrong with it, as a sentence for
 * the admin, or null. Always null on a self-hosted install, and for a name that doesn't resolve
 * (yet). The check that counts is the one `tenantFetch` makes when the request is sent.
 */
export async function tenantUrlProblem(url: string, opts: { lookup?: Lookup; env?: Record<string, string | undefined> } = {}): Promise<string | null> {
  if (!hosted(opts.env)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "That isn't a web address. It should start with https://.";
  }
  if (parsed.protocol !== "https:") return "The address must start with https://.";
  try {
    await resolvePublic(parsed.hostname, opts);
    return null;
  } catch (err) {
    return err instanceof BlockedAddressError ? `${parsed.hostname} can't be used: it is, or resolves to, ${REFUSED}.` : null;
  }
}

/**
 * For an allowed-hosts list saved on hosted Gustwork: the first entry that is a refused IP address,
 * as a sentence for the admin, or null. Names are checked when a sandbox asks for them.
 */
export function allowedHostsProblem(hosts: string[], env: Record<string, string | undefined> = process.env): string | null {
  if (!hosted(env)) return null;
  for (const entry of hosts) {
    const host = entry.replace(/^\*\./, "").replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([^:]+):\d+$/, "$1");
    if (isIP(host) && addressProblem(host)) return `${entry} can't be allowed: it is ${REFUSED}.`;
  }
  return null;
}
