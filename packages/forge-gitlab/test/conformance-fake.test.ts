import { FakeHost, fakeWorld, forgeConformance, rateLimited } from "@gustwork/forge-conformance";
import { GitLabClient, GitLabCodeHost, GitLabForge } from "../src/index";
import { fakeGitLab } from "./fake-gitlab";

/**
 * The suite every forge passes, against a stand-in for GitLab's API. A project in a subgroup, as most are.
 * GitLab has no list of required checks per branch ("required-checks"): a pipeline's own rules
 * (`allow_failure`, manual jobs) say what blocks it, and the adapter already goes by those.
 */
forgeConformance("GitLab (stand-in)", {
  kind: "gitlab",
  skip: ["required-checks"],
  setup: async () => {
    const host = new FakeHost();
    const web = "https://gitlab.test";
    const { fetch, retry, rateLimit } = rateLimited(fakeGitLab(host, web));
    const client = new GitLabClient({ token: "glpat-fake", web, fetch, retry });
    return { rateLimit, ...fakeWorld({ host, repo: "acme/platform/api", fork: "gustwork-bot/api", forge: new GitLabForge(client, { sleep: async () => {} }), codeHost: new GitLabCodeHost(client) }) };
  },
});
