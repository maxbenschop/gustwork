import { FakeHost, fakeWorld, forgeConformance, rateLimited } from "@gustwork/forge-conformance";
import { describe, expect, it } from "vitest";
import { AzureDevOpsClient, AzureDevOpsCodeHost, AzureDevOpsForge } from "../src/index";
import { azureRefs, FAKE_PAT, fakeAzureDevOps } from "./fake-azure-devops";

/** The suite every forge passes, against a stand-in for Azure DevOps' REST API. */
forgeConformance("Azure DevOps (stand-in)", {
  kind: "azure-devops",
  // The adapter doesn't open a pull request from a fork yet (gustwork#213).
  skip: ["fork-head"],
  setup: async () => {
    const host = new FakeHost();
    const web = "https://dev.azure.test";
    const { fetch, retry, rateLimit } = rateLimited(fakeAzureDevOps(host, web));
    const client = new AzureDevOpsClient({ web, organization: "acme", auth: { kind: "pat", token: FAKE_PAT }, fetch, retry });
    const repo = "acme/Payments/api";
    return { rateLimit, ...fakeWorld({ host, repo, forge: new AzureDevOpsForge(client), codeHost: new AzureDevOpsCodeHost(client), refs: azureRefs(host, repo) }) };
  },
});

describe("whose vote it is (gustwork#396)", () => {
  const web = "https://dev.azure.test";
  /** An open pull request with one commit. `answer` changes what the stand-in says. */
  async function opened(answer: (text: string) => string = (text) => text) {
    const host = new FakeHost();
    const repo = host.repo("acme/Payments/api", { "a.txt": "a\n" });
    repo.commit("gustwork/x", { "a.txt": "b\n" });
    const standIn = fakeAzureDevOps(host, web);
    const fetch = (async (url: string, init?: RequestInit) => {
      const res = await standIn(url, init);
      return new URL(url).pathname.endsWith("/threads") ? new Response(answer(await res.text()), res) : res;
    }) as typeof globalThis.fetch;
    const forge = new AzureDevOpsForge(new AzureDevOpsClient({ web, organization: "acme", auth: { kind: "pat", token: FAKE_PAT }, fetch }));
    const { number: pr } = await forge.openPullRequest({ repo: repo.path, head: "gustwork/x", base: "main", title: "t", body: "", draft: false });
    const change = repo.change(pr)!;
    const vote = (by: string, state: "approved" | "changes_requested") => change.reviews.push({ by, bot: false, state, sha: change.headSha, at: host.tick(), body: "" });
    return { repo, change, vote, status: () => forge.pullRequestStatus({ repo: repo.path, pr }) };
  }

  it("knows the commit an approval was given on after a later push, so it isn't taken for a review of what is there now", async () => {
    const { repo, change, vote, status } = await opened();
    const approvedSha = change.headSha;
    vote("priya", "approved");
    expect(await status()).toMatchObject({ review: { state: "approved", by: ["priya"] }, headSha: approvedSha, approvedSha });
    const headSha = repo.commit("gustwork/x", { "a.txt": "c\n" });
    expect(await status()).toMatchObject({ review: { state: "approved", by: ["priya"] }, headSha, approvedSha });
    // Somebody else's vote on the new commit says nothing about the approval; approving again does.
    vote("sam", "changes_requested");
    vote("sam", "approved");
    expect(await status()).toMatchObject({ approvedSha: headSha });
  });

  it("goes by the approvals that stand: one taken back later doesn't move the commit", async () => {
    const { repo, change, vote, status } = await opened();
    const approvedSha = change.headSha;
    vote("priya", "approved");
    const headSha = repo.commit("gustwork/x", { "a.txt": "c\n" });
    vote("sam", "approved");
    vote("sam", "changes_requested");
    const s = await status();
    expect(s).toMatchObject({ headSha, review: { state: "changes_requested", by: ["sam"] }, approvedSha: null });
    change.reviews.splice(1);
    expect(await status()).toMatchObject({ headSha, approvedSha });
  });

  it("also reads the form Microsoft's API reference shows, with the person's id in the vote itself", async () => {
    const { repo, change, vote, status } = await opened((text) => {
      const { value } = JSON.parse(text) as { value: { properties?: Record<string, unknown>; identities?: Record<string, { id: string }> }[] };
      const older = value.map(({ identities, ...t }) => (identities ? { ...t, properties: { CodeReviewThreadType: t.properties!.CodeReviewThreadType, CodeReviewVoteResult: t.properties!.CodeReviewVoteResult, CodeReviewVotedByTfId: { $value: identities["1"]!.id.toUpperCase() } } } : t));
      return JSON.stringify({ value: older });
    });
    const approvedSha = change.headSha;
    vote("priya", "approved");
    const headSha = repo.commit("gustwork/x", { "a.txt": "c\n" });
    expect(await status()).toMatchObject({ headSha, approvedSha });
  });
});
