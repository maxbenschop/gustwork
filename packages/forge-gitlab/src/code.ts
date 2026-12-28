import { pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";
import { MAX_CODE_FILE_BYTES, readTar, type CodeHost, type CodeRepo, type SourceFile } from "@gustwork/core";
import { failure, GitLabClient, projectId, type GitLabOptions } from "./client";

/**
 * Where the code search indexer reads code on GitLab: project archives at a commit,
 * fetched with the access token, so it can only ever read projects the token is a
 * member of (for a group access token: the group's projects).
 */
export class GitLabCodeHost implements CodeHost {
  readonly kind = "gitlab";
  readonly web: string;
  private gl: GitLabClient;

  constructor(opts: GitLabOptions | GitLabClient) {
    this.gl = opts instanceof GitLabClient ? opts : new GitLabClient(opts);
    this.web = this.gl.web;
  }

  /** Every project the token is a member of that has a repository; archived ones are left out. */
  async repos(): Promise<CodeRepo[]> {
    const q = new URLSearchParams({ membership: "true", archived: "false", simple: "true", order_by: "id", sort: "asc", pagination: "keyset", per_page: "100" });
    const projects = await this.gl.all<{ path_with_namespace: string; default_branch?: string | null }>("", `/projects?${q}`, 200);
    // No default branch: an empty repository, with nothing to index.
    return projects.filter((p) => p.default_branch).map((p) => ({ repo: p.path_with_namespace, defaultBranch: p.default_branch! }));
  }

  async head(repo: string): Promise<{ defaultBranch: string; commit: string }> {
    const project = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}`)) as { default_branch?: string | null };
    if (!project.default_branch) throw new Error(`${repo} is empty`);
    const branch = (await this.gl.json(repo, "GET", `/projects/${projectId(repo)}/repository/branches/${encodeURIComponent(project.default_branch)}`)) as { commit?: { id?: string } };
    const commit = branch.commit?.id ?? "";
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`GitLab returned no commit for ${repo}@${project.default_branch}`);
    return { defaultBranch: project.default_branch, commit };
  }

  async *files(repo: string, commit: string): AsyncIterable<SourceFile> {
    const path = `/projects/${projectId(repo)}/repository/archive.tar.gz?sha=${encodeURIComponent(commit)}`;
    // GitLab refuses archive downloads that look like a web page's cross-site request (406). Node's
    // fetch marks every request `Sec-Fetch-Mode: cors` unless told it is same-origin.
    const res = await this.gl.request("GET", path, undefined, { accept: "*/*" }, { mode: "same-origin" });
    if (!res.ok || !res.body) throw await failure(repo, res, `GitLab GET the archive of ${repo}@${commit.slice(0, 12)}`);
    // Not `pipe`: a download that is cut off must fail this index, not the process.
    const gunzip = pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), createGunzip(), () => {});
    try {
      for await (const entry of readTar(gunzip, { maxFileBytes: MAX_CODE_FILE_BYTES })) {
        // Every path starts with "<name>-<sha>-<sha>/".
        const slash = entry.path.indexOf("/");
        const file = slash === -1 ? "" : entry.path.slice(slash + 1);
        if (!file || file.endsWith("/")) continue;
        yield entry.bytes ? { path: file, bytes: entry.bytes } : { path: file, bytes: new Uint8Array(0), skipped: entry.size };
      }
    } finally {
      gunzip.destroy();
    }
  }
}
