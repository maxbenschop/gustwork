import { forgeConformance } from "@gustwork/forge-conformance";
import { describe, it } from "vitest";
import { realCloudWorld, realDataCenterWorld } from "./real-world";

/**
 * The same suite against a real Bitbucket. It creates (and deletes) a repository, and on Data
 * Center a project too, so it runs only when asked (docs/code-hosts.md):
 *
 *   GUSTWORK_CONFORMANCE=bitbucket BITBUCKET_CONFORMANCE_WORKSPACE=<workspace> \
 *   BITBUCKET_CONFORMANCE_TOKEN=<workspace access token> BITBUCKET_CONFORMANCE_ADMIN_TOKEN=<a person's token> \
 *   pnpm --filter @gustwork/forge-bitbucket test
 *
 *   GUSTWORK_CONFORMANCE=bitbucket-dc BITBUCKET_DC_CONFORMANCE_URL=http://127.0.0.1:7990 \
 *   BITBUCKET_DC_CONFORMANCE_TOKEN=<a system administrator's HTTP access token> \
 *   pnpm --filter @gustwork/forge-bitbucket test
 */
const wanted = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",");
const env = process.env;

if (wanted.includes("bitbucket") && env.BITBUCKET_CONFORMANCE_WORKSPACE && env.BITBUCKET_CONFORMANCE_TOKEN && env.BITBUCKET_CONFORMANCE_ADMIN_TOKEN) {
  const opts = { workspace: env.BITBUCKET_CONFORMANCE_WORKSPACE, token: env.BITBUCKET_CONFORMANCE_TOKEN, adminToken: env.BITBUCKET_CONFORMANCE_ADMIN_TOKEN };
  forgeConformance(`Bitbucket Cloud (${opts.workspace})`, { kind: "bitbucket", skip: ["change-ref", "reopen", "fork-head"], setup: () => realCloudWorld(opts), timeoutMs: 60_000, settleMs: 20_000 });
} else {
  describe("forge conformance: a real Bitbucket Cloud", () =>
    it.skip("set GUSTWORK_CONFORMANCE=bitbucket, BITBUCKET_CONFORMANCE_WORKSPACE, BITBUCKET_CONFORMANCE_TOKEN and BITBUCKET_CONFORMANCE_ADMIN_TOKEN to run against Bitbucket Cloud", () => {}));
}

if (wanted.includes("bitbucket-dc") && env.BITBUCKET_DC_CONFORMANCE_URL && env.BITBUCKET_DC_CONFORMANCE_TOKEN) {
  const opts = { web: env.BITBUCKET_DC_CONFORMANCE_URL.replace(/\/+$/, ""), adminToken: env.BITBUCKET_DC_CONFORMANCE_TOKEN };
  forgeConformance(`Bitbucket Data Center at ${opts.web}`, { kind: "bitbucket-dc", skip: ["resolve-thread", "fork-head"], setup: () => realDataCenterWorld(opts), timeoutMs: 60_000, settleMs: 20_000 });
} else {
  describe("forge conformance: a real Bitbucket Data Center", () =>
    it.skip("set GUSTWORK_CONFORMANCE=bitbucket-dc, BITBUCKET_DC_CONFORMANCE_URL and BITBUCKET_DC_CONFORMANCE_TOKEN to run against Bitbucket Data Center", () => {}));
}
