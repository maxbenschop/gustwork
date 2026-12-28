import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { GIT_IDLE_LIMIT, OutputTail, pathInScopes, WHOLE_OUTPUT_BYTES } from "@gustwork/core";
import type { UpstreamRemote } from "./git";

/**
 * Path scopes (gustwork#221): a run of a guest team may push only commits that change files under
 * its paths (`services/payments/**`). The git gateway holds the push, works out which files it
 * changes, and refuses the whole push, naming the file, if one is outside them. Two checks:
 *
 * - Each new commit that is not already on the base branch, against its parents (for a merge, only
 *   what differs from every parent: what the merge itself changed). This keeps out-of-scope edits
 *   out of the branch's history.
 * - Each updated ref as a whole: its new tip against its merge base with the run's base branch on
 *   the repository, which is what its pull request changes. The per-commit check alone misses a
 *   merge that takes a file from an older upstream commit (`diff-tree -c` lists only paths that
 *   differ from every parent), and a ref moved to a commit that is already upstream.
 *
 * How: the pushed pack is indexed in a throwaway bare repository set up as a partial clone of the
 * upstream, so the objects a thin pack leaves out come from the code host with Gustwork's
 * credential. History is fetched without file contents, a little at first and deeper until the
 * merge base is certain: none of the commits between it and the two tips is a shallow boundary.
 */

const ZERO = /^0+$/;

/** Most bytes of a push the gateway holds to check, as GitHub's own limit for one push. */
export const MAX_CHECKED_PUSH = 2 * 1024 ** 3;

export interface PathCheck {
  /** Path scopes, as `parsePathScope` in @gustwork/core gives them. */
  scopes: readonly string[];
  remote: () => Promise<UpstreamRemote>;
  /** The run's own branch, to say which push was refused. */
  branch: string;
  /**
   * The run's base branch, and the repository it is on (the repository itself, also when the run
   * pushes to a fork; default: `remote`). A ref's change is its tip against the merge base with it.
   */
  base: { branch: string; remote?: () => Promise<UpstreamRemote> };
}

/** How deep the history is fetched, in turn, before all of it. */
const DEPTHS = [1, 64, 1024, 16384];

type Git = (args: string[], opts?: { stdin?: NodeJS.ReadableStream | string }) => Promise<Buffer>;

function gitIn(dir: string, ...remotes: UpstreamRemote[]): Git {
  // The credential goes to git through the environment (never argv, which other processes can read),
  // as an extra header on every request to its upstream, lazy fetches included.
  const headers = remotes.flatMap((r) => Object.entries(r.headers).map(([k, v]) => [`http.${r.url}.extraHeader`, `${k}: ${v}`] as const));
  const config = [...headers, ...Object.entries(GIT_IDLE_LIMIT)];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_DIR: dir,
    // git doesn't read Node's setting for certificate authorities of your own (docs/air-gapped.md).
    ...(process.env.NODE_EXTRA_CA_CERTS && { GIT_SSL_CAINFO: process.env.NODE_EXTRA_CA_CERTS }),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
  };
  return (args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn("git", args, { env, stdio: ["pipe", "pipe", "pipe"] });
      const out = new OutputTail(WHOLE_OUTPUT_BYTES);
      const err = new OutputTail();
      child.stdout.on("data", (d: Buffer) => {
        out.push(d);
        // All of it counts, and the run decides how much there is: a small pack can unpack to anything.
        if (out.truncated) child.kill("SIGKILL");
      });
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (out.truncated) return reject(new Error(`git ${args[0]} printed more than ${WHOLE_OUTPUT_BYTES / 1024 ** 2} MB`));
        if (code === 0) resolve(out.bytes());
        else reject(new Error(err.text().trim().slice(-800) || `git ${args[0]} exited with ${code}`));
      });
      // Either side may stop first: git at a bad pack, the file at a full disk. The exit code tells.
      child.stdin.on("error", () => {});
      if (typeof opts.stdin === "object") pipeline(opts.stdin, child.stdin, () => {});
      else child.stdin.end(opts.stdin);
    });
}

/** The parents of each commit, from `git cat-file --batch` output. */
function parseCommits(batch: Buffer): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let pos = 0;
  while (pos < batch.length) {
    const nl = batch.indexOf(0x0a, pos);
    if (nl < 0) break;
    const [oid, type, size] = batch.subarray(pos, nl).toString("latin1").split(" ");
    const body = batch.subarray(nl + 1, nl + 1 + Number(size)).toString("utf8");
    pos = nl + 1 + Number(size) + 1;
    if (type !== "commit") continue;
    const parents: string[] = [];
    for (const line of body.split("\n")) {
      if (line === "") break;
      if (line.startsWith("parent ")) parents.push(line.slice(7));
    }
    out.set(oid!, parents);
  }
  return out;
}

/** What a push changes: each new commit against its parents, and each updated ref against its base. */
export interface PushedChanges {
  commits: { commit: string; paths: string[] }[];
  refs: { ref: string; mergeBase: string; paths: string[] }[];
}

/**
 * What a push changes. `pack` is the push body's file and `packStart` the byte where its pack
 * begins (after the commands). Throws when it can't tell: the caller refuses the push then.
 */
export async function pushedChanges(
  packFile: string,
  packStart: number,
  commands: readonly { newOid: string; ref: string }[],
  remote: UpstreamRemote,
  base: { branch: string; remote?: UpstreamRemote; /** How deep to fetch history, in turn, before all of it (tests). */ depths?: readonly number[] },
): Promise<PushedChanges> {
  const dir = await mkdtemp(join(tmpdir(), "gustwork-push-check-"));
  try {
    // The base branch is read from the repository itself; when the run pushes to a fork, that is another remote.
    const baseRemote = base.remote && base.remote.url !== remote.url ? base.remote : undefined;
    const git = gitIn(dir, remote, ...(baseRemote ? [baseRemote] : []));
    await git(["init", "-q", "--bare", dir]);
    const config: [string, string][] = [
      ["remote.origin.url", remote.url],
      ["remote.origin.promisor", "true"],
      ["remote.origin.partialclonefilter", "blob:none"],
      ["extensions.partialClone", "origin"],
      ["protocol.version", "2"],
      ["core.bare", "true"],
    ];
    if (baseRemote) config.push(["remote.base.url", baseRemote.url], ["remote.base.promisor", "true"], ["remote.base.partialclonefilter", "blob:none"]);
    for (const [k, v] of config) await git(["config", k, v]);
    // --fix-thin: objects a thin pack deltas against are fetched from the upstream (a partial clone fetches what it lacks).
    const indexed = (await git(["index-pack", "--stdin", "--fix-thin"], { stdin: createReadStream(packFile, { start: packStart }) })).toString("utf8");
    const hash = /^(?:pack|keep)\t([0-9a-f]{40,64})/m.exec(indexed)?.[1];
    if (!hash) throw new Error(`unexpected index-pack output: ${indexed.trim().slice(0, 200)}`);
    const listed = (await git(["show-index"], { stdin: createReadStream(join(dir, "objects", "pack", `pack-${hash}.idx`)) })).toString("utf8");
    const oids = listed.split("\n").map((l) => l.split(" ")[1]).filter((o): o is string => !!o);
    // Only the commits are read: the files in a push may be of any size.
    const types = oids.length ? (await git(["cat-file", "--batch-check=%(objecttype) %(objectname)"], { stdin: `${oids.join("\n")}\n` })).toString("latin1") : "";
    const packed = types.split("\n").flatMap((l) => (l.startsWith("commit ") ? [l.slice(7)] : []));
    const commits = parseCommits(packed.length ? await git(["cat-file", "--batch"], { stdin: `${packed.join("\n")}\n` }) : Buffer.alloc(0));
    const updated = commands.filter((c) => !ZERO.test(c.newOid));

    // From the upstream, without file contents: the parents of the new commits, the tips that are
    // already there (a ref moved to an upstream commit), and the base branch. Deeper each round
    // until every merge base is certain.
    const upstream = [...new Set([...[...commits.values()].flat(), ...updated.map((c) => c.newOid)])].filter((o) => !commits.has(o));
    const BASE = "refs/gustwork/base";
    const gitFetch = async (depth: number | null, ...args: string[]) => {
      // All of it: --unshallow, but only while the repository is shallow (git refuses it on a complete
      // one, which the fetch before may have just made it), and a plain fetch otherwise.
      const how = depth === null ? ((await isShallow(dir)) ? ["--unshallow"] : []) : [`--depth=${depth}`];
      await git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", ...how, ...args]);
    };
    const fetchHistory = async (depth: number | null) => {
      await gitFetch(depth, baseRemote ? "base" : "origin", `+refs/heads/${base.branch}:${BASE}`);
      if (upstream.length) await gitFetch(depth, "origin", ...upstream);
    };
    let refs: PushedChanges["refs"] | null = null;
    for (const depth of [...(base.depths ?? DEPTHS), null]) {
      await fetchHistory(depth);
      refs = await refChanges(git, dir, updated, BASE);
      if (refs) break;
    }
    if (!refs) throw new Error(`no common history between the pushed branch and ${base.branch}`);

    // Commits already on the base branch are not the run's own. A pack holds them when the run pushes
    // to a fork that is behind the repository: git sends every commit of the base branch the fork
    // lacks. Only the rest is checked one by one. A fetch with --depth can make a commit of the pack
    // a shallow boundary, which hides its parents from git, so what git finds on the base branch is
    // followed down the pack's own parent links too. A commit behind a shallow boundary elsewhere
    // counts as not on it: a cut-off history checks more, never less.
    const notOnBase = commits.size ? new Set((await git(["rev-list", "--stdin"], { stdin: `${[...commits.keys()].join("\n")}\n^${BASE}\n` })).toString("utf8").split("\n").filter(Boolean)) : new Set<string>();
    const onBase = new Set<string>();
    const queue = [...commits.keys()].filter((c) => !notOnBase.has(c));
    for (let c = queue.pop(); c; c = queue.pop()) {
      if (onBase.has(c) || !commits.has(c)) continue;
      onBase.add(c);
      queue.push(...commits.get(c)!);
    }
    const out: PushedChanges = { commits: [], refs };
    for (const [commit, parents] of commits) {
      if (onBase.has(commit)) continue;
      // -c: for a merge, only paths that differ from every parent. --root: a first commit adds everything.
      const args = ["diff-tree", "-r", "-z", "--name-only", "--no-commit-id", "--no-renames", ...(parents.length > 1 ? ["-c"] : parents.length === 0 ? ["--root"] : []), commit];
      out.commits.push({ commit, paths: (await git(args)).toString("utf8").split("\0").filter(Boolean) });
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function shallowCommits(dir: string): Promise<Set<string>> {
  try {
    return new Set((await readFile(join(dir, "shallow"), "utf8")).split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

const isShallow = async (dir: string) => (await shallowCommits(dir)).size > 0;

/**
 * Each updated ref against its merge base with the base branch, or null when the history fetched so
 * far can't tell for certain: no merge base, or a shallow boundary among the commits between the
 * merge base and either tip (the true merge base may lie behind it). With several merge bases (a
 * criss-cross), the paths that differ from any of them.
 */
async function refChanges(git: Git, dir: string, updated: readonly { newOid: string; ref: string }[], base: string): Promise<PushedChanges["refs"] | null> {
  const shallow = await shallowCommits(dir);
  const out: PushedChanges["refs"] = [];
  for (const { newOid, ref } of updated) {
    let bases: string[];
    try {
      bases = (await git(["merge-base", "--all", base, newOid])).toString("utf8").split("\n").filter(Boolean);
    } catch {
      return null; // exit 1: none in the history fetched so far
    }
    if (!bases.length) return null;
    if (shallow.size) {
      // A merge base that is itself a shallow boundary is fine: only the commits above it matter.
      const between = (await git(["rev-list", base, newOid, "--not", ...bases])).toString("utf8").split("\n");
      if (between.some((c) => shallow.has(c))) return null;
    }
    const paths = new Set<string>();
    for (const b of bases) for (const p of (await git(["diff-tree", "-r", "-z", "--name-only", "--no-renames", b, newOid])).toString("utf8").split("\0")) if (p) paths.add(p);
    out.push({ ref, mergeBase: bases[0]!, paths: [...paths] });
  }
  return out;
}

/** Why the push must be refused, or null. Fails closed: a push it can't check is refused. */
export async function checkPushPaths(packFile: string, packStart: number, commands: readonly { newOid: string; ref: string }[], check: PathCheck): Promise<string | null> {
  // Only deletions: no pack, nothing changes.
  if (commands.every((c) => ZERO.test(c.newOid))) return null;
  let changes: PushedChanges;
  try {
    changes = await pushedChanges(packFile, packStart, commands, await check.remote(), { branch: check.base.branch, remote: await (check.base.remote ?? check.remote)() });
  } catch (err) {
    return `this run may change only ${list(check.scopes)}, and Gustwork couldn't check which files this push changes: ${err instanceof Error ? err.message : String(err)}`;
  }
  for (const c of changes.commits) {
    const outside = c.paths.find((p) => !pathInScopes(p, check.scopes));
    if (outside) return `this run may change only ${list(check.scopes)}: commit ${c.commit.slice(0, 12)} changes ${outside}. Move that change out of the branch, then push again`;
  }
  for (const r of changes.refs) {
    const outside = r.paths.find((p) => !pathInScopes(p, check.scopes));
    if (outside) return `this run may change only ${list(check.scopes)}: ${r.ref.replace(/^refs\/heads\//, "")} changes ${outside} against ${check.base.branch}. Make the branch match ${check.base.branch} there, then push again`;
  }
  return null;
}

const list = (scopes: readonly string[]) => (scopes.length === 1 ? scopes[0]! : `${scopes.slice(0, -1).join(", ")} and ${scopes.at(-1)}`);
