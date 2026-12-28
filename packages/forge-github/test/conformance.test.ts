import { FakeHost, fakeWorld, forgeConformance, rateLimited } from "@gustwork/forge-conformance";
import { GitHubCodeHost, GitHubForge, TokenAuth } from "../src/index";
import { fakeGitHub } from "./fake-github";

/** The suite every forge passes (docs/code-hosts.md), against a stand-in for GitHub's API. */
forgeConformance("GitHub (stand-in)", {
  kind: "github",
  setup: async () => {
    const host = new FakeHost();
    const { fetch: fetchImpl, retry, rateLimit } = rateLimited(fakeGitHub(host));
    const auth = new TokenAuth("ghs_fake");
    const world = fakeWorld({ host, repo: "acme/api", fork: "gustwork-bot/api", forge: new GitHubForge(auth, { fetch: fetchImpl, retry }), codeHost: new GitHubCodeHost({ auth, fetch: fetchImpl }) });
    return { ...world, rateLimit, status: async (sha, context, state, description) => host.find("acme/api")!.setStatus(sha, context, state, description) };
  },
});
