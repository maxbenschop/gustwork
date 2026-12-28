import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DIRECTORY_SCOPE, GoogleDirectory, googleDirectoryFromEnv } from "../src/index";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** `pages` answers for the person; `parents` answers for a group email used as the userKey. */
function fakeGoogle(pages: { email: string }[][], parents: Record<string, string[]> = {}) {
  const calls: { url: string; auth?: string; body?: string }[] = [];
  let tokens = 0;
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, auth: (init.headers as Record<string, string>)?.authorization, body: init.body ? String(init.body) : undefined });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: `ya29.${++tokens}`, expires_in: 3600 });
    const key = new URL(url).searchParams.get("userKey")!;
    const isGroup = key in parents || pages.flat().some((g) => g.email.toLowerCase() === key) || Object.values(parents).flat().includes(key);
    if (isGroup) return Response.json({ groups: (parents[key] ?? []).map((email) => ({ email })) });
    const page = Number(new URL(url).searchParams.get("pageToken") ?? 0);
    return Response.json({ groups: pages[page], nextPageToken: page + 1 < pages.length ? String(page + 1) : undefined });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Google Workspace directory", () => {
  it("signs a JWT as the admin with read-only group scope, and lists every page of groups", async () => {
    const g = fakeGoogle([[{ email: "Eng-Payments@acme.com" }], [{ email: "gustwork-admins@acme.com" }]]);
    const dir = new GoogleDirectory({ clientEmail: "gustwork@proj.iam.gserviceaccount.com", privateKey: pem, adminEmail: "admin@acme.com", fetch: g.fetchImpl });
    expect(await dir.groupsFor("ana@acme.com")).toEqual(["eng-payments@acme.com", "gustwork-admins@acme.com"]);

    const assertion = new URLSearchParams(g.calls[0]!.body).get("assertion")!;
    const [h, p, sig] = assertion.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toMatchObject({ iss: "gustwork@proj.iam.gserviceaccount.com", sub: "admin@acme.com", scope: DIRECTORY_SCOPE });
    expect(g.calls[1]!.url).toContain("userKey=ana%40acme.com");
    expect(g.calls[1]!.auth).toBe("Bearer ya29.1");
  });

  it("includes groups the person is in through nested groups, once each", async () => {
    const g = fakeGoogle([[{ email: "eng-payments@acme.com" }, { email: "oncall@acme.com" }]], {
      "eng-payments@acme.com": ["eng@acme.com"],
      "oncall@acme.com": ["eng@acme.com"],
      "eng@acme.com": ["everyone@acme.com"],
    });
    const dir = new GoogleDirectory({ clientEmail: "a", privateKey: pem, adminEmail: "admin@acme.com", fetch: g.fetchImpl });
    expect((await dir.groupsFor("ana@acme.com")).sort()).toEqual(["eng-payments@acme.com", "eng@acme.com", "everyone@acme.com", "oncall@acme.com"]);
  });

  it("stops at a cycle of groups", async () => {
    const g = fakeGoogle([[{ email: "x@acme.com" }]], { "x@acme.com": ["y@acme.com"], "y@acme.com": ["x@acme.com"] });
    const dir = new GoogleDirectory({ clientEmail: "a", privateKey: pem, adminEmail: "admin@acme.com", fetch: g.fetchImpl });
    expect((await dir.groupsFor("ana@acme.com")).sort()).toEqual(["x@acme.com", "y@acme.com"]);
  });

  it("reuses the access token across sign-ins", async () => {
    const g = fakeGoogle([[]]);
    const dir = new GoogleDirectory({ clientEmail: "a", privateKey: pem, adminEmail: "admin@acme.com", fetch: g.fetchImpl });
    await dir.groupsFor("a@acme.com");
    await dir.groupsFor("b@acme.com");
    expect(g.calls.filter((c) => c.url.includes("oauth2")).length).toBe(1);
  });

  it("throws when Google refuses, so the caller can fail closed", async () => {
    const fetchImpl = (async (url: string) => (url.includes("oauth2") ? Response.json({ access_token: "t", expires_in: 3600 }) : new Response("Not Authorized", { status: 403 }))) as typeof fetch;
    const dir = new GoogleDirectory({ clientEmail: "a", privateKey: pem, adminEmail: "admin@acme.com", fetch: fetchImpl });
    await expect(dir.groupsFor("a@acme.com")).rejects.toThrow("403");
  });

  it("is configured from the environment, or not at all", () => {
    expect(googleDirectoryFromEnv({}, () => "", "admin@acme.com")).toBeNull();
    const json = JSON.stringify({ client_email: "a@b", private_key: pem });
    expect(googleDirectoryFromEnv({ GOOGLE_DIRECTORY_CREDENTIALS_PATH: "/k.json" }, () => json, "admin@acme.com")).toBeInstanceOf(GoogleDirectory);
  });
});
