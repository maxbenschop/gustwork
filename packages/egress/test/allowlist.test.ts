import { describe, expect, it } from "vitest";
import { DEFAULT_ALLOWED_HOSTS, isAllowed, normalizeAllowlist, parseAllowEntry, parseAllowlist } from "../src/allowlist";

describe("allowlist", () => {
  it("parses hosts, wildcards, ports and pasted URLs", () => {
    expect(parseAllowEntry("Registry.NPMJS.org")).toEqual({ host: "registry.npmjs.org", wildcard: false, port: undefined });
    expect(parseAllowEntry("*.githubusercontent.com")).toEqual({ host: "githubusercontent.com", wildcard: true, port: undefined });
    expect(parseAllowEntry("ollama.internal:11434")).toEqual({ host: "ollama.internal", wildcard: false, port: 11434 });
    expect(parseAllowEntry("https://user@pypi.org/simple/")).toEqual({ host: "pypi.org", wildcard: false, port: undefined });
    expect(parseAllowEntry("[::1]:8080")).toEqual({ host: "::1", wildcard: false, port: 8080 });
    expect(parseAllowEntry("10.0.0.5")).toEqual({ host: "10.0.0.5", wildcard: false, port: undefined });
  });

  it("rejects things that are not hosts", () => {
    for (const bad of ["", "*", "*.", "foo bar", "a..b", "host:99999", "host:abc", "-bad.com", "évil.com"]) {
      expect(parseAllowEntry(bad), bad).toHaveProperty("error");
    }
    expect(() => parseAllowlist("ok.com\nnot a host!")).toThrow();
  });

  it("matches exact hosts on 80 and 443 only", () => {
    const rules = parseAllowlist("registry.npmjs.org");
    expect(isAllowed(rules, "registry.npmjs.org", 443)).toBe(true);
    expect(isAllowed(rules, "REGISTRY.npmjs.org.", 80)).toBe(true);
    expect(isAllowed(rules, "registry.npmjs.org", 22)).toBe(false);
    expect(isAllowed(rules, "npmjs.org", 443)).toBe(false);
    expect(isAllowed(rules, "evil-registry.npmjs.org", 443)).toBe(false);
    expect(isAllowed(rules, "registry.npmjs.org.evil.com", 443)).toBe(false);
  });

  it("matches wildcard subdomains but not the bare domain or lookalikes", () => {
    const rules = parseAllowlist("*.example.com");
    expect(isAllowed(rules, "a.example.com", 443)).toBe(true);
    expect(isAllowed(rules, "a.b.example.com", 443)).toBe(true);
    expect(isAllowed(rules, "example.com", 443)).toBe(false);
    expect(isAllowed(rules, "badexample.com", 443)).toBe(false);
  });

  it("uses only the given port when an entry has one", () => {
    const rules = parseAllowlist("gateway.internal:4000");
    expect(isAllowed(rules, "gateway.internal", 4000)).toBe(true);
    expect(isAllowed(rules, "gateway.internal", 443)).toBe(false);
  });

  it("has what Maven, Gradle and Go need on the default list, and no host where anybody can keep files (gustwork#401, gustwork#402)", () => {
    const rules = parseAllowlist(DEFAULT_ALLOWED_HOSTS);
    for (const host of ["repo.maven.apache.org", "repo1.maven.org", "plugins.gradle.org", "plugins-artifacts.gradle.org", "services.gradle.org", "proxy.golang.org", "sum.golang.org"]) expect(isAllowed(rules, host, 443), host).toBe(true);
    // Where Go's mirror and Gradle's download page redirect to: the worker follows the first, a preset opens the second.
    for (const host of ["storage.googleapis.com", "github.com", "release-assets.githubusercontent.com"]) expect(isAllowed(rules, host, 443), host).toBe(false);
  });

  it("normalizes a pasted list for storage", () => {
    expect(normalizeAllowlist("pypi.org, https://PyPI.org/simple\n\n *.crates.io  github.com:22")).toEqual(["pypi.org", "*.crates.io", "github.com:22"]);
    expect(normalizeAllowlist("")).toEqual([]);
  });
});
