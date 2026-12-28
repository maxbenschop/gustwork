import "server-only";
import { isBitbucket, type CodeHostKind, type Forge } from "@gustwork/core";
import { AzureDevOpsForge } from "@gustwork/forge-azure-devops";
import { bitbucketForge } from "@gustwork/forge-bitbucket";
import { GitHubForge } from "@gustwork/forge-github";
import { GitLabForge } from "@gustwork/forge-gitlab";
import { cache } from "react";
import { azureDevOpsConnection, bitbucketConnection, codeHostKind, gitlabConnection, workspaceHostKind } from "./code-host";
import { githubConnection } from "./github";

/**
 * A code host, for the few things a form asks it while someone waits: which branches a repository
 * has, and whether one exists (gustwork#207). The install's default host, or a workspace's (pass
 * the workspace or its kind, gustwork#212). Read-only, and null when that host isn't connected.
 * Everything that changes the host stays in the worker.
 */
export const hostForge = async (which?: CodeHostKind | { codeHost: string | null } | null): Promise<Pick<Forge, "branchHead" | "branches" | "defaultBranch"> | null> =>
  forgeOf(which == null ? await codeHostKind() : typeof which === "string" ? which : await workspaceHostKind(which));

const forgeOf = cache(async (kind: CodeHostKind): Promise<Pick<Forge, "branchHead" | "branches" | "defaultBranch"> | null> => {
  if (kind === "gitlab") {
    const conn = await gitlabConnection();
    return conn ? new GitLabForge(conn.client) : null;
  }
  if (isBitbucket(kind)) {
    const conn = await bitbucketConnection();
    return conn ? bitbucketForge(conn.client) : null;
  }
  if (kind === "azure-devops") {
    const conn = await azureDevOpsConnection();
    return conn ? new AzureDevOpsForge(conn.client) : null;
  }
  const conn = await githubConnection();
  return conn ? new GitHubForge(conn.auth({ readOnly: true }), conn.urls) : null;
});
