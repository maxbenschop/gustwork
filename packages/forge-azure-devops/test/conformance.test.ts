import { forgeConformance } from "@gustwork/forge-conformance";
import { describe, it } from "vitest";
import { realAzureDevOpsWorld } from "./real-world";

/**
 * The same suite against a real Azure DevOps organization. It creates (and deletes) a repository
 * in an existing project, so it runs only when asked:
 *
 *   GUSTWORK_CONFORMANCE=azure-devops AZURE_DEVOPS_CONFORMANCE_ORG=<org> \
 *   AZURE_DEVOPS_CONFORMANCE_PROJECT=<project> AZURE_DEVOPS_CONFORMANCE_TOKEN=<pat> \
 *   AZURE_DEVOPS_CONFORMANCE_REVIEWER_TOKEN=<another account's pat> \
 *   pnpm --filter @gustwork/forge-azure-devops test
 *
 * AZURE_DEVOPS_CONFORMANCE_URL points it at Azure DevOps Server. Both tokens need Code (read, write
 * & manage), Build (read), Work Items (read & write), Identity (read) and Project and Team (read).
 */
const enabled = (process.env.GUSTWORK_CONFORMANCE ?? "").split(",").includes("azure-devops");
const env = process.env;
const org = env.AZURE_DEVOPS_CONFORMANCE_ORG;
const project = env.AZURE_DEVOPS_CONFORMANCE_PROJECT;
const token = env.AZURE_DEVOPS_CONFORMANCE_TOKEN;
const reviewerToken = env.AZURE_DEVOPS_CONFORMANCE_REVIEWER_TOKEN;

if (enabled && org && project && token && reviewerToken) {
  forgeConformance(`Azure DevOps organization ${org}`, {
    kind: "azure-devops",
    skip: ["fork-head"],
    setup: () => realAzureDevOpsWorld({ web: env.AZURE_DEVOPS_CONFORMANCE_URL, org, project, token, reviewerToken }),
    timeoutMs: 60_000,
    settleMs: 20_000,
  });
} else {
  describe("forge conformance: a real Azure DevOps organization", () =>
    it.skip("set GUSTWORK_CONFORMANCE=azure-devops and the AZURE_DEVOPS_CONFORMANCE_* variables to run against an organization", () => {}));
}
