/** IPv4 arithmetic for the microVM bridge. */

export interface Subnet {
  cidr: string;
  prefix: number;
  netmask: string;
  /** The bridge's own address: the first usable one. Sandboxes reach the worker's proxy here. */
  host: string;
  /** First and last guest addresses, as numbers. */
  first: number;
  last: number;
}

export const toNumber = (ip: string) => {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) throw new Error(`"${ip}" is not an IPv4 address`);
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
};
export const toIp = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

export function parseSubnet(cidr: string): Subnet {
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(cidr);
  const prefix = Number(m?.[2]);
  if (!m || prefix < 8 || prefix > 29) throw new Error(`"${cidr}" is not a usable subnet: write it like 172.30.0.0/16, with a prefix from 8 to 29`);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const base = (toNumber(m[1]!) & mask) >>> 0;
  const broadcast = (base | ~mask) >>> 0;
  return { cidr: `${toIp(base)}/${prefix}`, prefix, netmask: toIp(mask), host: toIp(base + 1), first: base + 2, last: broadcast - 1 };
}

/** The lowest guest address nobody uses. */
export function allocateIp(subnet: Subnet, used: Iterable<string>): string {
  const taken = new Set(used);
  for (let n = subnet.first; n <= subnet.last; n++) {
    const ip = toIp(n);
    if (!taken.has(ip)) return ip;
  }
  throw new Error(`no free address left in ${subnet.cidr}`);
}

/** A locally administered MAC address that is unique as long as the IP is. */
export const macFor = (ip: string) => ["06", "00", ...ip.split(".").map((p) => Number(p).toString(16).padStart(2, "0"))].join(":");

/**
 * The guest kernel's command line. `ip=` makes the kernel configure eth0 (and
 * bring up lo) before init runs, so images need no network tools. Without
 * `gateway` the guest has no route beyond the bridge.
 */
export function bootArgs(o: { ip: string; netmask: string; gateway?: string; agentPort: number; dns?: string[] }): string {
  const args = ["console=ttyS0", "reboot=k", "panic=1", "pci=off", "quiet", `ip=${o.ip}::${o.gateway ?? ""}:${o.netmask}::eth0:off`, "init=/gustwork/init", `gustwork.port=${o.agentPort}`];
  if (o.dns?.length) args.push(`gustwork.dns=${o.dns.join(",")}`);
  return args.join(" ");
}
