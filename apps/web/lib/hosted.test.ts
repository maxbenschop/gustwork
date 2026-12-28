/** HALL-49: hosted addresses, and cookies that stay on the organization's own host. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { githubRelayTarget, isSignUpHost, isSignUpPath, organizationUrl, relaySecret, relayState, signUpBaseUrl } from "./hosted";

const WEB = resolve(import.meta.dirname, "..");

beforeEach(() => {
  process.env.GUSTWORK_HOSTED = "1";
  process.env.GUSTWORK_HOSTED_DOMAIN = "gustwork.test";
});
afterEach(() => {
  delete process.env.GUSTWORK_HOSTED;
  delete process.env.GUSTWORK_HOSTED_DOMAIN;
  delete process.env.GUSTWORK_URL;
});

describe("hosted addresses", () => {
  it("sign people up only on the bare hosted domain", () => {
    expect(isSignUpHost("gustwork.test")).toBe(true);
    expect(isSignUpHost("GUSTWORK.test:443")).toBe(true);
    expect(isSignUpHost("acme.gustwork.test")).toBe(false);
    expect(isSignUpHost("evil-gustwork.test")).toBe(false);
    delete process.env.GUSTWORK_HOSTED;
    expect(isSignUpHost("gustwork.test")).toBe(false);
  });

  it("knows the sign-up paths", () => {
    expect(isSignUpPath("/sign-up")).toBe(true);
    expect(isSignUpPath("/sign-up/verify")).toBe(true);
    expect(isSignUpPath("/sign-upx")).toBe(false);
    expect(isSignUpPath("/sign-in")).toBe(false);
  });

  it("forwards GitHub's redirect only to the organization the state names, under the hosted domain", () => {
    expect(isSignUpPath("/github/callback")).toBe(true);
    const secret = "a".repeat(32);
    const q = new URLSearchParams({ code: "c0de", state: relayState("acme", secret), extra: "dropped" });
    expect(githubRelayTarget(q)).toBe(`https://acme.gustwork.test/admin/setup/trial/callback?code=c0de&state=acme.${secret}`);
    process.env.GUSTWORK_URL = "http://gustwork.test:3000";
    expect(githubRelayTarget(new URLSearchParams({ error: "access_denied", state: relayState("acme", secret) }))).toBe(
      `http://acme.gustwork.test:3000/admin/setup/trial/callback?state=acme.${secret}&error=access_denied`,
    );
    for (const state of ["", "acme", `evil.com/.${secret}`, `ACME.${secret}`, `acme.short`, `a.${secret}`, `acme.${secret}@evil.com`]) {
      expect(githubRelayTarget(new URLSearchParams({ code: "c", state })), state).toBeNull();
    }
  });

  it("forwards HALL-50's installation round trips to their own pages, with the installation GitHub names", () => {
    const secret = "b".repeat(43);
    const connect = new URLSearchParams({ state: relayState("acme", secret, "c"), installation_id: "123", setup_action: "install", code: "x" });
    expect(githubRelayTarget(connect)).toBe(`https://acme.gustwork.test/admin/setup/github/claim?code=x&state=acme.c.${secret}&installation_id=123&setup_action=install`);
    expect(githubRelayTarget(new URLSearchParams({ state: relayState("acme", secret, "a"), code: "y" }))).toBe(`https://acme.gustwork.test/github/approve/callback?code=y&state=acme.a.${secret}`);
    expect(relaySecret(relayState("acme", secret, "c"), "c")).toBe(secret);
    // A trial's state, or the other flow's, is no claim state.
    expect(relaySecret(relayState("acme", secret), "c")).toBeNull();
    expect(relaySecret(relayState("acme", secret, "a"), "c")).toBeNull();
    expect(githubRelayTarget(new URLSearchParams({ state: `acme.x.${secret}` }))).toBeNull();
    expect(isSignUpPath("/api/webhooks/github")).toBe(true);
  });

  it("builds an organization's address from the sign-up domain's", () => {
    expect(organizationUrl("https://gustwork.test", "acme")).toBe("https://acme.gustwork.test");
    expect(organizationUrl("http://gustwork.test:3000", "acme")).toBe("http://acme.gustwork.test:3000");
  });

  it("take the sign-up address from configuration: https on the hosted domain, or GUSTWORK_URL when it names that host", () => {
    expect(signUpBaseUrl()).toBe("https://gustwork.test");
    process.env.GUSTWORK_URL = "http://gustwork.test:3000";
    expect(signUpBaseUrl()).toBe("http://gustwork.test:3000");
    process.env.GUSTWORK_URL = "https://other.example";
    expect(signUpBaseUrl()).toBe("https://gustwork.test");
    process.env.GUSTWORK_URL = "not a url";
    expect(signUpBaseUrl()).toBe("https://gustwork.test");
  });
});

describe("cookies", () => {
  /**
   * A cookie with a Domain attribute is sent to every subdomain, so a session cookie set for
   * gustwork.test would reach every organization's address. Every cookie the web app sets is
   * host-only: no `domain` option anywhere.
   */
  it("never name a domain, so they stay on the host that set them", () => {
    const files = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) files(path, out);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
      }
      return out;
    };
    const sets: string[] = [];
    const offenders: string[] = [];
    for (const path of [...files(join(WEB, "app")), ...files(join(WEB, "lib")), join(WEB, "proxy.ts")]) {
      const text = readFileSync(path, "utf8");
      for (const m of text.matchAll(/\b(?:cookies\(\)\)|cookies|jar)\.set\(([^;]*)/g)) {
        sets.push(relative(WEB, path));
        if (/\bdomain\b/i.test(m[1]!)) offenders.push(relative(WEB, path));
      }
    }
    expect(sets.length, "the pattern should find the cookie writes it checks").toBeGreaterThan(4);
    expect(sets).toContain("lib/auth.ts");
    expect(offenders).toEqual([]);
  });
});

describe("regions (HALL-54)", () => {
  afterEach(() => {
    delete process.env.GUSTWORK_REGION;
    delete process.env.GUSTWORK_REGIONS;
  });

  it("is only this region when no others are listed", async () => {
    const { signUpRegions, regionSignUpUrl } = await import("./hosted");
    expect(signUpRegions()).toEqual([{ id: "eu", url: "https://gustwork.test" }]);
    expect(regionSignUpUrl("", {})).toBeNull();
    expect(regionSignUpUrl("eu", {})).toBeNull();
    expect(regionSignUpUrl("us", {})).toBeUndefined();
  });

  it("sends a sign-up for another region to that region's deployment, with the organization's name and address but not the person's", async () => {
    const { signUpRegions, regionSignUpUrl } = await import("./hosted");
    process.env.GUSTWORK_REGION = "eu";
    process.env.GUSTWORK_REGIONS = "eu=https://gustwork.test, us=https://us.gustwork.test/ignored, bad=http://evil.example, x=not a url";
    expect(signUpRegions()).toEqual([
      { id: "eu", url: "https://gustwork.test" },
      { id: "us", url: "https://us.gustwork.test" },
    ]);
    expect(regionSignUpUrl("US", { ownerName: "Ana", email: "ana@acme.com", orgName: "Acme", slug: "acme" })).toBe(
      "https://us.gustwork.test/sign-up?orgName=Acme&slug=acme",
    );
    expect(regionSignUpUrl("us", { ownerName: "Ana", email: "ana@acme.com" })).toBe("https://us.gustwork.test/sign-up");
    expect(regionSignUpUrl("eu", { orgName: "Acme" })).toBeNull();
    expect(regionSignUpUrl("bad", {})).toBeUndefined();
  });
});

describe("source page (HALL-54)", () => {
  it("names the running commit and links to its tree", async () => {
    const { runningSource, DEFAULT_SOURCE_URL } = await import("./source");
    expect(runningSource({ GUSTWORK_COMMIT: "ABCDEF1234567", GUSTWORK_VERSION_BUILT: "0.4.0" })).toEqual({
      commit: "abcdef1234567",
      version: "0.4.0",
      repository: DEFAULT_SOURCE_URL,
      url: `${DEFAULT_SOURCE_URL}/tree/abcdef1234567`,
    });
    expect(runningSource({ GUSTWORK_COMMIT: "not a sha; rm -rf", GUSTWORK_SOURCE_URL: "javascript:alert(1)" })).toMatchObject({ commit: null, url: DEFAULT_SOURCE_URL });
    expect(runningSource({ GUSTWORK_SOURCE_URL: "https://git.example/gustwork/" }).url).toBe("https://git.example/gustwork");
  });
});
