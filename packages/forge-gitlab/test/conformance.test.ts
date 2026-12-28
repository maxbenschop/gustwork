import { forgeConformance } from "@gustwork/forge-conformance";
import { describe, it } from "vitest";
import { realGitLabWorld } from "./real-world";

/**
 * The same suite against a real GitLab. It creates (and deletes) a group, so it runs only when asked:
 *
 *   GUSTWORK_CONFORMANCE=gitlab GITLAB_CONFORMANCE_URL=http://127.0.0.1:8929 \
 *   GITLAB_CONFORMANCE_TOKEN=<an administrator's or group owner's token, api scope> \
 *   pnpm --filter @gustwork/forge-gitlab test
 *
 * docs/code-hosts.md shows how to start a GitLab to point it at.
 */
const enabled = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",").includes("gitlab");
const web = process.env.GITLAB_CONFORMANCE_URL;
const adminToken = process.env.GITLAB_CONFORMANCE_TOKEN;

if (enabled && web && adminToken) {
  forgeConformance(`GitLab at ${web}`, { kind: "gitlab", setup: () => realGitLabWorld({ web, adminToken }), timeoutMs: 60_000, settleMs: 20_000 });
} else {
  describe("forge conformance: a real GitLab", () => it.skip("set GUSTWORK_CONFORMANCE=gitlab, GITLAB_CONFORMANCE_URL and GITLAB_CONFORMANCE_TOKEN to run against a GitLab", () => {}));
}
