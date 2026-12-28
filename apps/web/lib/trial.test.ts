/** HALL-56: the checks on GitHub's redirect before a trial starts. */
import { describe, expect, it } from "vitest";
import { hostedGitHubOAuth, pendingProblem, type TrialPending } from "./trial";

const org = "00000000-0000-4000-8000-000000000001";
const user = "00000000-0000-4000-8000-000000000002";
const pending: TrialPending = { state: `acme.${"s".repeat(32)}`, organizationId: org, userId: user, expiresAt: 10_000 };
const ok = { state: pending.state, organizationId: org, userId: user, now: 5_000 };

describe("trial redirect checks", () => {
  it("accepts the redirect the same owner, organization and browser started", () => {
    expect(pendingProblem(pending, ok)).toBeNull();
  });

  it("refuses a redirect without the pending cookie (another browser, or already used)", () => {
    expect(pendingProblem(null, ok)).toMatch(/another browser/);
  });

  it("refuses an expired one", () => {
    expect(pendingProblem(pending, { ...ok, now: 10_001 })).toMatch(/too long/);
  });

  it("refuses a state GitHub didn't send for this cookie", () => {
    expect(pendingProblem(pending, { ...ok, state: null })).toMatch(/wasn't started here/);
    expect(pendingProblem(pending, { ...ok, state: `acme.${"t".repeat(32)}` })).toMatch(/wasn't started here/);
    expect(pendingProblem(pending, { ...ok, state: "acme.x" })).toMatch(/wasn't started here/);
  });

  it("refuses another organization or another person", () => {
    expect(pendingProblem(pending, { ...ok, organizationId: "00000000-0000-4000-8000-000000000009" })).toMatch(/someone else/);
    expect(pendingProblem(pending, { ...ok, userId: "00000000-0000-4000-8000-000000000009" })).toMatch(/someone else/);
  });

  it("needs both the client id and the secret of the hosted App", () => {
    expect(hostedGitHubOAuth({})).toBeNull();
    expect(hostedGitHubOAuth({ GITHUB_APP_CLIENT_ID: "Iv1.a" })).toBeNull();
    expect(hostedGitHubOAuth({ GITHUB_APP_CLIENT_ID: "Iv1.a", GITHUB_APP_CLIENT_SECRET: "s" })).toEqual({ clientId: "Iv1.a", clientSecret: "s" });
  });
});
