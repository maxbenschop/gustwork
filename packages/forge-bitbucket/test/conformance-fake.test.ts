import { FakeHost, fakeWorld, forgeConformance, rateLimited } from "@gustwork/forge-conformance";
import { BitbucketCloudClient, BitbucketCloudCodeHost, BitbucketCloudForge, BitbucketDataCenterClient, BitbucketDataCenterCodeHost, BitbucketDataCenterForge } from "../src/index";
import { CLOUD_API, CLOUD_TOKEN, CLOUD_WEB, fakeBitbucketCloud } from "./fake-cloud";
import { DC_TOKEN, DC_WEB, fakeBitbucketDataCenter } from "./fake-datacenter";

/**
 * The suite every forge passes, against stand-ins for both Bitbucket APIs. Bitbucket Cloud
 * serves no ref for a pull request's head over git ("change-ref"): it names the branch instead.
 * A declined pull request stays declined there ("reopen"): a new one is opened instead.
 * Neither Bitbucket has labels on pull requests ("labels"). Bitbucket Cloud's merge checks count
 * builds without naming any ("required-checks"); Data Center's required builds name them.
 * Neither adapter opens a pull request from a fork yet ("fork-head", gustwork#213).
 */
forgeConformance("Bitbucket Cloud (stand-in)", {
  kind: "bitbucket",
  skip: ["change-ref", "reopen", "labels", "required-checks", "fork-head"],
  setup: async () => {
    const host = new FakeHost();
    const { fetch, retry, rateLimit } = rateLimited(fakeBitbucketCloud(host));
    const client = new BitbucketCloudClient({ token: CLOUD_TOKEN, web: CLOUD_WEB, api: CLOUD_API, fetch, retry });
    return { rateLimit, ...fakeWorld({ host, repo: "acme/api", forge: new BitbucketCloudForge(client, { sleep: async () => {} }), codeHost: new BitbucketCloudCodeHost(client, ["acme"]) }) };
  },
});

forgeConformance("Bitbucket Data Center (stand-in)", {
  kind: "bitbucket-dc",
  skip: ["labels", "resolve-thread", "fork-head"],
  setup: async () => {
    const host = new FakeHost();
    const { fetch, retry, rateLimit } = rateLimited(fakeBitbucketDataCenter(host));
    const client = new BitbucketDataCenterClient({ token: DC_TOKEN, web: DC_WEB, fetch, retry });
    return { rateLimit, ...fakeWorld({ host, repo: "PAY/api", forge: new BitbucketDataCenterForge(client, { sleep: async () => {} }), codeHost: new BitbucketDataCenterCodeHost(client) }) };
  },
});
