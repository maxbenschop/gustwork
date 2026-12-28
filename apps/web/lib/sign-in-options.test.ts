/**
 * HALL-108 review: the sign-in page and Your account (and /add-passkey) follow one rule for SSO. While
 * any domain requires SSO, nobody is offered a passkey or a GitHub link, including people outside
 * that domain, because the sign-in page would never let them use it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ ssoEnforced: false, hasPasskeys: true, hasLinks: true }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => new Map() }));
vi.mock("./trial", () => ({ hostedGitHubOAuth: () => null }));
vi.mock("./sign-in", () => ({ baseUrl: async () => "https://gustwork.acme.test", cookieSecure: async () => true }));
vi.mock("./db", () => {
  const row = { clientId: "Iv1.abc", secret: "enc", web: "https://github.com", api: "https://api.github.com" };
  const chain = { select: () => chain, from: () => chain, where: async () => [row] };
  return { db: chain };
});
vi.mock("@gustwork/db", () => ({ isHosted: () => false, openSecret: async () => "secret", githubApps: {} }));
vi.mock("@gustwork/forge-github", () => ({ githubUrls: () => ({ web: "https://github.com", api: "https://api.github.com" }) }));
vi.mock("@gustwork/auth", () => ({
  relyingParty: (url: string, name: string) => ({ id: new URL(url).hostname, name, origin: url }),
  ssoEnforced: async () => state.ssoEnforced,
  organizationHasPasskeys: async () => state.hasPasskeys,
  organizationHasGitHubLinks: async () => state.hasLinks,
}));

const { accountChoices, signInChoices } = await import("./sign-in-options");

const org = { id: "o1", name: "Acme", baseUrl: "https://gustwork.acme.test" };

beforeEach(() => {
  state.ssoEnforced = false;
  state.hasPasskeys = true;
  state.hasLinks = true;
  delete process.env.GITHUB_APP_ID;
});

describe("sign-in choices and account choices", () => {
  it("offer passkeys and GitHub everywhere when no domain requires SSO", async () => {
    expect(await signInChoices(org)).toEqual({ passkey: true, github: true });
    expect(await accountChoices(org)).toEqual({ passkey: true, github: true });
  });

  it("offer neither, to anyone, while a domain requires SSO (someone at gmail.com included)", async () => {
    state.ssoEnforced = true;
    expect(await signInChoices(org)).toEqual({ passkey: false, github: false });
    expect(await accountChoices(org)).toEqual({ passkey: false, github: false });
  });

  it("let Your account offer them before anyone has a passkey or a GitHub link", async () => {
    state.hasPasskeys = false;
    state.hasLinks = false;
    expect(await signInChoices(org)).toEqual({ passkey: false, github: false });
    expect(await accountChoices(org)).toEqual({ passkey: true, github: true });
  });
});
