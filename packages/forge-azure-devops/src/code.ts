import { isRepoPath, MAX_CODE_FILE_BYTES, type CodeHost, type CodeRepo, type SourceFile } from "@gustwork/core";
import { AzureDevOpsClient, failure, repoApi, versioned, type AzureDevOpsOptions } from "./client";
import { readZip } from "./zip";

/** A repository's zip is read whole (its directory is at the end); bigger ones are not indexed. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

/**
 * Where the code search indexer reads code on Azure DevOps: repositories of the connected
 * organization, read at a commit as a zip, with the connection's credential, so it can only
 * ever read what that identity can.
 */
export class AzureDevOpsCodeHost implements CodeHost {
  readonly kind = "azure-devops";
  readonly web: string;
  private az: AzureDevOpsClient;

  constructor(opts: AzureDevOpsOptions | AzureDevOpsClient) {
    this.az = opts instanceof AzureDevOpsClient ? opts : new AzureDevOpsClient(opts);
    this.web = this.az.web;
  }

  /**
   * Every repository in the organization the identity can read, across its projects. Disabled and
   * empty ones are left out, and so are names Gustwork can't use as they are (with spaces).
   */
  async repos(): Promise<CodeRepo[]> {
    const org = this.az.organization;
    const repos = await this.az.list<{ name: string; project: { name: string }; defaultBranch?: string; isDisabled?: boolean }>("", `/${encodeURIComponent(org)}/_apis/git/repositories`, 1);
    return repos
      .filter((r) => r.defaultBranch && !r.isDisabled)
      .map((r) => ({ repo: `${org}/${r.project.name}/${r.name}`, defaultBranch: r.defaultBranch!.replace(/^refs\/heads\//, "") }))
      .filter((r) => isRepoPath("azure-devops", r.repo));
  }

  async head(repo: string): Promise<{ defaultBranch: string; commit: string }> {
    const r = (await this.az.json(repo, "GET", repoApi(repo))) as { defaultBranch?: string };
    if (!r.defaultBranch) throw new Error(`${repo} is empty`);
    const branch = r.defaultBranch.replace(/^refs\/heads\//, "");
    const refs = await this.az.list<{ name: string; objectId: string }>(repo, `${repoApi(repo)}/refs?filter=${encodeURIComponent(`heads/${branch}`)}`, 1);
    const commit = refs.find((x) => x.name === r.defaultBranch)?.objectId ?? "";
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`Azure DevOps returned no commit for ${repo}@${branch}`);
    return { defaultBranch: branch, commit };
  }

  async *files(repo: string, commit: string): AsyncIterable<SourceFile> {
    const q = new URLSearchParams({ scopePath: "/", recursionLevel: "Full", "versionDescriptor.version": commit, "versionDescriptor.versionType": "commit", $format: "zip", download: "true" });
    const res = await this.az.request("GET", versioned(`${repoApi(repo)}/items?${q}`), undefined, { accept: "application/zip" });
    if (!res.ok || res.status === 203) throw await failure(repo, res, `Azure DevOps GET the archive of ${repo}@${commit.slice(0, 12)}`);
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > MAX_ARCHIVE_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${repo} is ${length} bytes as a zip; the limit is ${MAX_ARCHIVE_BYTES}`);
    }
    const zip = new Uint8Array(await res.arrayBuffer());
    for (const entry of readZip(zip, { maxFileBytes: MAX_CODE_FILE_BYTES })) {
      const path = entry.path.replace(/^\/+/, "");
      if (!path) continue;
      yield entry.bytes ? { path, bytes: entry.bytes } : { path, bytes: new Uint8Array(0), skipped: entry.size };
    }
  }
}
