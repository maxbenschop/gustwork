import { describe, expect, it } from "vitest";
import { authorizeUrl, exchangeCode, OAuthTokens, oauthAppFromEnv, refreshCredentials, revokeCredentials } from "../src/index";
import { fakeApi } from "./fake";

const app = { clientId: "cid", clientSecret: "csecret" };
const REDIRECT = "https://gustwork.acme.dev/api/docs/oauth/callback";

describe("authorizeUrl", () => {
  it("asks Notion for a user-owned connection, Atlassian for read-only Confluence scopes with a refresh token, Google for read-only Drive offline", () => {
    const notion = new URL(authorizeUrl("notion", app, REDIRECT, "st"));
    expect(notion.origin + notion.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(Object.fromEntries(notion.searchParams)).toEqual({ client_id: "cid", redirect_uri: REDIRECT, response_type: "code", state: "st", owner: "user" });

    const atl = new URL(authorizeUrl("confluence", app, REDIRECT, "st")).searchParams;
    expect(atl.get("audience")).toBe("api.atlassian.com");
    expect(atl.get("scope")!.split(" ")).toEqual(["read:page:confluence", "read:space:confluence", "read:me", "offline_access"]);

    const g = new URL(authorizeUrl("gdrive", app, REDIRECT, "st")).searchParams;
    expect(g.get("scope")).toBe("https://www.googleapis.com/auth/drive.readonly");
    expect([g.get("access_type"), g.get("prompt")]).toEqual(["offline", "consent"]);
  });
});

describe("oauthAppFromEnv", () => {
  it("needs both the id and the secret", () => {
    expect(oauthAppFromEnv("gdrive", { GUSTWORK_GOOGLE_CLIENT_ID: "a" })).toBeUndefined();
    expect(oauthAppFromEnv("gdrive", { GUSTWORK_GOOGLE_CLIENT_ID: "a", GUSTWORK_GOOGLE_CLIENT_SECRET: "b" })).toEqual({ clientId: "a", clientSecret: "b" });
  });
});

describe("exchangeCode", () => {
  it("Notion: basic auth, and the workspace and owner from the token response", async () => {
    const api = fakeApi({
      "POST https://api.notion.com/v1/oauth/token": () => ({ access_token: "ntn_1", workspace_id: "w1", workspace_name: "Acme", owner: { user: { name: "Jane", person: { email: "jane@acme.com" } } } }),
    });
    const r = await exchangeCode("notion", app, "code1", REDIRECT, api.fetch);
    expect(r).toEqual({ credentials: { accessToken: "ntn_1", refreshToken: undefined, expiresAt: undefined }, account: { who: "Jane (jane@acme.com)", notionWorkspace: { id: "w1", name: "Acme" } } });
    expect(api.calls[0]!.auth).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
  });

  it("Confluence: the person and the Confluence sites the token reaches", async () => {
    const api = fakeApi({
      "POST https://auth.atlassian.com/oauth/token": ({ body }) => {
        expect(body).toMatchObject({ grant_type: "authorization_code", code: "code1", client_id: "cid", client_secret: "csecret", redirect_uri: REDIRECT });
        return { access_token: "at", refresh_token: "rt", expires_in: 3600 };
      },
      "GET https://api.atlassian.com/me": () => ({ name: "Jane", email: "jane@acme.com" }),
      "GET https://api.atlassian.com/oauth/token/accessible-resources": () => [
        { id: "c1", url: "https://acme.atlassian.net", name: "acme", scopes: ["read:page:confluence"] },
        { id: "j1", url: "https://jira-only.atlassian.net", name: "jira", scopes: ["read:jira-work"] },
      ],
    });
    const r = await exchangeCode("confluence", app, "code1", REDIRECT, api.fetch);
    expect(r.credentials).toMatchObject({ accessToken: "at", refreshToken: "rt" });
    expect(r.credentials.expiresAt).toBeGreaterThan(Date.now());
    expect(r.account).toEqual({ who: "Jane (jane@acme.com)", atlassianSites: [{ id: "c1", url: "https://acme.atlassian.net", name: "acme" }] });
  });

  it("Google: form-encoded, and who from Drive's about", async () => {
    const api = fakeApi({
      "POST https://oauth2.googleapis.com/token": ({ init }) => {
        expect(String(init.body)).toContain("grant_type=authorization_code");
        return { access_token: "ya29", refresh_token: "1//rt", expires_in: 3599 };
      },
      "GET https://www.googleapis.com/drive/v3/about": () => ({ user: { displayName: "Jane", emailAddress: "jane@acme.com" } }),
    });
    expect((await exchangeCode("gdrive", app, "code1", REDIRECT, api.fetch)).account.who).toBe("Jane (jane@acme.com)");
  });

  it("explains a refused code", async () => {
    const api = fakeApi({ "POST https://oauth2.googleapis.com/token": () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Bad Request" }), { status: 400 }) });
    await expect(exchangeCode("gdrive", app, "x", REDIRECT, api.fetch)).rejects.toThrow("Google refused to finish connecting (Bad Request).");
  });
});

describe("refreshing", () => {
  it("keeps Google's refresh token and takes Atlassian's rotated one", async () => {
    const g = fakeApi({ "POST https://oauth2.googleapis.com/token": () => ({ access_token: "new", expires_in: 3600 }) });
    expect(await refreshCredentials("gdrive", app, { accessToken: "old", refreshToken: "keep" }, g.fetch)).toMatchObject({ accessToken: "new", refreshToken: "keep" });
    const a = fakeApi({ "POST https://auth.atlassian.com/oauth/token": () => ({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }) });
    expect(await refreshCredentials("confluence", app, { accessToken: "old", refreshToken: "rt" }, a.fetch)).toMatchObject({ refreshToken: "rotated" });
  });

  it("refreshes once for many concurrent requests, saves the new tokens, and refreshes before expiry", async () => {
    let n = 0;
    const api = fakeApi({ "POST https://auth.atlassian.com/oauth/token": () => ({ access_token: `at${++n}`, refresh_token: `rt${n}`, expires_in: 3600 }) });
    const saved: unknown[] = [];
    const tokens = new OAuthTokens("confluence", app, { accessToken: "at0", refreshToken: "rt0", expiresAt: Date.now() + 30_000 }, async (c) => void saved.push(c), api.fetch);
    expect(await Promise.all([tokens.token(), tokens.token(), tokens.token()])).toEqual(["at1", "at1", "at1"]);
    expect(saved).toHaveLength(1);
    // A 401 for a token another request already replaced doesn't refresh again.
    expect(await tokens.refresh("at0")).toBe("at1");
    expect(n).toBe(1);
  });

  it("can't renew a token without a refresh token or without the app", async () => {
    await expect(new OAuthTokens("notion", app, { accessToken: "x" }, async () => {}).refresh()).rejects.toMatchObject({ kind: "auth" });
    await expect(new OAuthTokens("gdrive", undefined, { accessToken: "x", refreshToken: "y" }, async () => {}).refresh()).rejects.toMatchObject({ kind: "auth", message: expect.stringContaining("GUSTWORK_GOOGLE_CLIENT_ID") });
  });
});

describe("revokeCredentials", () => {
  it("revokes Google's refresh token and Notion's access token; Atlassian has no endpoint", async () => {
    const api = fakeApi({ "POST https://oauth2.googleapis.com/revoke": () => ({}), "POST https://api.notion.com/v1/oauth/revoke": () => ({}) });
    expect(await revokeCredentials("gdrive", app, { accessToken: "a", refreshToken: "r" }, api.fetch)).toBe(true);
    expect(String(api.calls.length)).toBe("1");
    expect(await revokeCredentials("notion", app, { accessToken: "a" }, api.fetch)).toBe(true);
    expect(await revokeCredentials("confluence", app, { accessToken: "a" }, api.fetch)).toBe(false);
  });

  it("returns false when the call fails, instead of throwing", async () => {
    const down = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await revokeCredentials("gdrive", app, { accessToken: "a" }, down)).toBe(false);
  });
});
