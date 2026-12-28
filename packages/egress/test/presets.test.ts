import { describe, expect, it } from "vitest";
import { DEFAULT_ALLOWED_HOSTS, normalizeAllowlist, parseAllowEntry } from "../src/allowlist";
import { EGRESS_PRESETS, presetById, presetForHost, presetsAdded, presetsIn } from "../src/presets";

describe("egress presets", () => {
  it("have unique ids and names", () => {
    expect(new Set(EGRESS_PRESETS.map((p) => p.id)).size).toBe(EGRESS_PRESETS.length);
    expect(new Set(EGRESS_PRESETS.map((p) => p.name)).size).toBe(EGRESS_PRESETS.length);
  });

  for (const p of EGRESS_PRESETS) {
    describe(p.name, () => {
      it("lists valid, exact hostnames on the default ports", () => {
        expect(p.hosts.length).toBeGreaterThan(0);
        for (const h of p.hosts) {
          const r = parseAllowEntry(h);
          expect(r, h).not.toHaveProperty("error");
          // No wildcards and no extra ports: a preset opens exactly the hosts it names.
          expect(r, h).toMatchObject({ host: h, wildcard: false, port: undefined });
        }
      });

      it("is already in stored form, without duplicates", () => {
        expect(normalizeAllowlist([...p.hosts])).toEqual(p.hosts);
      });

      it("adds nothing the default list already has", () => {
        expect(p.hosts.filter((h) => DEFAULT_ALLOWED_HOSTS.includes(h))).toEqual([]);
      });

      it("is suggested for each of its hosts", () => {
        for (const h of p.hosts) expect(presetForHost(h)?.id, h).toBe(p.id);
      });
    });
  }

  it("lists exactly these hosts", () => {
    expect(Object.fromEntries(EGRESS_PRESETS.map((p) => [p.id, p.hosts]))).toMatchSnapshot();
  });

  it("suggests nothing for unrelated hosts, subdomains or other ports", () => {
    expect(presetForHost("example.com")).toBeUndefined();
    expect(presetForHost("evil.github.com")).toBeUndefined();
    expect(presetForHost("github.com.evil.com")).toBeUndefined();
    expect(presetForHost("github.com", 22)).toBeUndefined();
    expect(presetForHost("GitHub.com")?.id).toBe("github-downloads");
  });

  it("finds the presets a list holds in full, and which a save added", () => {
    const rust = presetById("rust")!;
    expect(presetsIn([...DEFAULT_ALLOWED_HOSTS])).toEqual([]);
    expect(presetsIn(["sh.rustup.rs"])).toEqual([]);
    expect(presetsIn([...DEFAULT_ALLOWED_HOSTS, ...rust.hosts]).map((p) => p.id)).toEqual(["rust"]);
    expect(presetsAdded(["nodejs.org"], ["nodejs.org", ...rust.hosts]).map((p) => p.name)).toEqual(["Rust toolchains"]);
    expect(presetsAdded(["nodejs.org", ...rust.hosts], ["nodejs.org", ...rust.hosts])).toEqual([]);
  });
});
