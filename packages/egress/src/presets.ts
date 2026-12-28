import { isAllowed, parseAllowlist } from "./allowlist";

/**
 * A named, reviewed list of hosts an environment can add in one step (Admin → Environments).
 * Presets only fill in the host list: what is saved is the list itself, so a business unit's
 * environment is still capped by the organization's egress ceiling, and the worker caps it again.
 * Every entry is an exact hostname: no wildcards, so a preset never opens more than it names.
 */
export interface EgressPreset {
  id: string;
  name: string;
  /** What needs it, in a few words. */
  description: string;
  hosts: readonly string[];
}

export const EGRESS_PRESETS: readonly EgressPreset[] = [
  {
    id: "github-downloads",
    name: "GitHub downloads",
    description: "Release lookups and assets, raw files, source archives, and Gradle itself for the Gradle wrapper",
    hosts: ["github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com", "raw.githubusercontent.com"],
  },
  {
    id: "node-native",
    name: "Node native modules",
    description: "Node.js headers for node-gyp builds",
    hosts: ["nodejs.org"],
  },
  {
    id: "playwright",
    name: "Playwright browsers",
    description: "Browser downloads for playwright install",
    hosts: ["cdn.playwright.dev", "playwright.download.prss.microsoft.com", "playwright.azureedge.net", "playwright-akamai.azureedge.net", "playwright-verizon.azureedge.net"],
  },
  {
    id: "prisma",
    name: "Prisma",
    description: "Query and schema engine binaries",
    hosts: ["binaries.prisma.sh"],
  },
  {
    id: "rust",
    name: "Rust toolchains",
    description: "rustup and toolchain downloads",
    hosts: ["sh.rustup.rs", "static.rust-lang.org"],
  },
  {
    id: "containers",
    name: "Container registries",
    description: "Docker Hub and GitHub Container Registry",
    hosts: ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "ghcr.io", "pkg-containers.githubusercontent.com"],
  },
  {
    id: "debian-ubuntu",
    name: "Debian/Ubuntu packages",
    description: "apt package archives and security updates",
    hosts: ["deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com"],
  },
];

export const presetById = (id: string): EgressPreset | undefined => EGRESS_PRESETS.find((p) => p.id === id);

/** The preset that would let a sandbox reach `host` on `port`, to suggest when a request to it was blocked. */
export function presetForHost(host: string, port = 443): EgressPreset | undefined {
  return EGRESS_PRESETS.find((p) => isAllowed(parseAllowlist([...p.hosts]), host, port));
}

/** The presets every host of which is in `hosts` (a stored allowlist), in preset order. */
export function presetsIn(hosts: readonly string[]): EgressPreset[] {
  const have = new Set(hosts.map((h) => h.trim().toLowerCase()));
  return EGRESS_PRESETS.filter((p) => p.hosts.every((h) => have.has(h)));
}

/** The presets `next` has in full that `prev` did not: what a save added, for the audit log. */
export function presetsAdded(prev: readonly string[], next: readonly string[]): EgressPreset[] {
  const before = new Set(presetsIn(prev).map((p) => p.id));
  return presetsIn(next).filter((p) => !before.has(p.id));
}
