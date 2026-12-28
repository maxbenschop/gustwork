import { isIPv6 } from "node:net";

/**
 * How many reverse proxies in front of Gustwork append to `X-Forwarded-For`
 * (GUSTWORK_TRUSTED_PROXIES, docs/security.md). 0, the default, trusts no forwarding header.
 */
export function trustedProxies(raw: string | undefined): number {
  const n = Number(raw ?? 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * The client address the audit log records, or null when it can't be trusted.
 *
 * Each trusted proxy appends the address it received the request from, so with
 * `hops` proxies the client is the entry `hops` places from the right. Anything
 * further left was sent by the client and could be anything. Without a trusted
 * proxy there is no address to record: Next.js doesn't expose the socket, and
 * only fills `X-Forwarded-For` when the client didn't send one.
 */
export function clientIpFrom(get: (name: string) => string | null, hops: number): string | null {
  if (hops < 1) return null;
  const chain = (get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Fewer entries than proxies: the request didn't come through all of them.
  return chain.length >= hops ? chain[chain.length - hops]! : null;
}

/**
 * Who a limit counts an address as: the address itself, and for IPv6 its /64, because one client
 * usually holds all of it and could use a new address for every try.
 */
export function networkOf(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!isIPv6(ip)) return ip;
  const [left, right] = ip.toLowerCase().split("::").map((part) => (part ? part.split(":") : []));
  const groups = right ? [...left!, ...Array<string>(Math.max(0, 8 - left!.length - right.length)).fill("0"), ...right] : left!;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
