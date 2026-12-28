import { ALWAYS_CHECKED_OUT, GIT_IDLE_LIMIT, safeWorkspacePaths, type CloneOptions } from "./checkout";
import { LEGACY_IDENTITY, type CommitPerson } from "./commit-identity";
import { POOLED_LABEL } from "./pool";
import type { Origin, Sandbox, SandboxProvider } from "./ports";
import { removeSandboxFiles, writeSandboxFiles, type SandboxFile } from "./sandbox-files";
import { finishCheckout, stripSubmoduleConfigScript } from "./submodules";

export const REPO_DIR = "/workspace/repo";
/** Optional script in the repo that installs dependencies and warms caches. Runs when a snapshot is built. */
export const SETUP_SCRIPT = ".gustwork/setup.sh";
/** Printed by the clone script when it reused a snapshot's clone, so the engine can say so. */
export const WARM_MARKER = "gustwork:warm-clone";

export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A shell script that leaves `base` checked out in REPO_DIR. When the sandbox
 * started from a snapshot of the same repo, it only fetches what changed since
 * (keeping installed dependencies and build caches); otherwise it clones.
 * Commits made in the clone come from `identity` (the workspace's commit author).
 *
 * The clone is blobless unless `clone.partial` is false: commits and trees come
 * down, file contents only when something reads them (a fetch into such a clone
 * keeps the filter, so the warm path needs no flag). A server that does not
 * know filters ignores the flag and sends everything. With `clone.paths`, only
 * those directories, the root's files and `.gustwork/` are checked out.
 */
export function cloneScript(origin: Origin, base: string, identity: CommitPerson = LEGACY_IDENTITY, clone: CloneOptions = {}): string {
  const config = Object.entries({ ...GIT_IDLE_LIMIT, ...origin.gitConfig });
  const cloneConfig = config.map(([k, v]) => `-c ${sh(`${k}=${v}`)} `).join("");
  const setConfig = config.map(([k, v]) => `git -C ${REPO_DIR} config ${sh(k)} ${sh(v)} && `).join("");
  const setIdentity = `git -C ${REPO_DIR} config user.name ${sh(identity.name)} && git -C ${REPO_DIR} config user.email ${sh(identity.email)}`;
  const refspec = sh(`+refs/heads/${base}:refs/remotes/origin/${base}`);
  const filter = clone.partial === false ? "" : "--filter=blob:none ";
  const paths = safeWorkspacePaths(clone.paths);
  const cone = `git -C ${REPO_DIR} sparse-checkout set --cone ${[...paths, ...ALWAYS_CHECKED_OUT].map(sh).join(" ")}`;
  // A snapshot is keyed by its paths, so on a warm start this changes nothing; it is here so a
  // sandbox can never show more, or less, of the repository than the workspace says.
  const sparse = paths.length ? `${cone} && ` : `{ [ "$(git -C ${REPO_DIR} config --bool core.sparseCheckout)" != true ] || git -C ${REPO_DIR} sparse-checkout disable; } && `;
  return (
    `if [ "$(git -C ${REPO_DIR} remote get-url origin 2>/dev/null)" = ${sh(origin.url)} ]; then ` +
    `${setConfig}git -C ${REPO_DIR} fetch -q --depth 50 origin ${refspec} && ` +
    `git -C ${REPO_DIR} checkout -q -f -B ${sh(base)} ${sh(`origin/${base}`)} && ${sparse}echo ${WARM_MARKER}; ` +
    `else rm -rf ${REPO_DIR} && git clone -q ${cloneConfig}--depth 50 ${filter}${paths.length ? "--sparse " : ""}--branch ${sh(base)} ${sh(origin.url)} ${REPO_DIR}${paths.length ? ` && ${cone}` : ""}; fi && ` +
    setIdentity
  );
}

/**
 * A shell script, run in REPO_DIR after `.gustwork/setup.sh`, that adds every
 * untracked path setup left behind (a `.venv/`, generated files, caches) to the
 * clone's local excludes. The files stay in the snapshot, but `git add -A` and
 * the local checks no longer see them, so a warm start gives the same PR as a
 * cold one. Paths are anchored to the repo root and glob characters escaped.
 */
export const EXCLUDE_SETUP_OUTPUT =
  `git -c core.quotePath=false ls-files --others --exclude-standard --directory | ` +
  `sed -e 's/[][*?\\]/\\\\&/g' -e 's|^|/|' >> "$(git rev-parse --git-path info/exclude)"`;

export interface SnapshotInput {
  provider: SandboxProvider;
  /** The environment's image the snapshot builds on. */
  image: string;
  /** Where to clone from. Its git config (the proxy lease) is removed before the snapshot is taken. */
  origin: Origin;
  /** The repository being cloned, as the code host names it: a submodule in it is always allowed. Default: read from `origin.url`. */
  repo?: string;
  base: string;
  /** How the workspace clones: blobless or not, its directories and its submodule repositories. The snapshot holds exactly that clone. */
  clone?: CloneOptions;
  /** A name for the image, e.g. "default-acme-api". */
  name: string;
  /** Extra labels for the sandbox the snapshot is built in (the organization it is built for). */
  labels?: Record<string, string>;
  /** Set on every command while building, e.g. the egress proxy variables. Never saved in the image. */
  env?: Record<string, string>;
  /**
   * Readies the sandbox for the setup script, after the config files are written, and returns the
   * script's variables: `env` with what else its programs need to reach their registries.
   */
  prepare?: (sandbox: Sandbox, env: Record<string, string>, log: (message: string) => void) => Promise<Record<string, string>>;
  /**
   * The environment's config files (registry mirrors), there while the setup script runs and
   * removed before the snapshot is taken: they may hold a token, and every run writes its own.
   */
  files?: readonly SandboxFile[];
  setupTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface Snapshot {
  image: string;
  /** The base branch commit the snapshot was cloned at. */
  commit: string;
  builtAt: number;
}

/**
 * Builds a repo snapshot: a sandbox image with the repo cloned at the base
 * branch and `.gustwork/setup.sh` (if the repo has one) already run, so a run
 * starting from it only has to fetch the commits since.
 */
export async function buildSnapshot(input: SnapshotInput, now: () => number = Date.now): Promise<Snapshot> {
  const { provider } = input;
  if (!provider.snapshot) throw new Error("this sandbox provider cannot take snapshots");
  const log = input.log ?? (() => {});
  // Labelled like an idle pooled sandbox, so the reaper removes it by age if the worker dies mid-build.
  const sandbox = await provider.create({ image: input.image, labels: { ...input.labels, snapshot: input.name, [POOLED_LABEL]: String(now()) } });
  try {
    const exec = async (cmd: string, cwd?: string, timeoutMs?: number, env = input.env) => {
      const r = await sandbox.exec(cmd, { cwd, env, timeoutMs });
      if (r.exitCode !== 0) throw new Error(`snapshot ${input.name}: ${cmd.slice(0, 120)} failed (${r.exitCode}): ${(r.stderr || r.stdout).slice(-1500)}`);
      return r.stdout;
    };
    await exec(cloneScript(input.origin, input.base, undefined, input.clone));
    // Before the setup script: it builds against the submodules and the LFS files (gustwork#208).
    await finishCheckout(
      (cmd) => sandbox.exec(cmd, { cwd: REPO_DIR, env: input.env }),
      input.repo ?? repoOfOrigin(input.origin),
      input.origin,
      input.clone ?? {},
      (message) => log(`snapshot ${input.name}: ${message}`),
    );
    const commit = (await exec("git rev-parse HEAD", REPO_DIR)).trim();
    const setup = (await sandbox.exec(`test -f ${SETUP_SCRIPT}`, { cwd: REPO_DIR })).exitCode === 0 ? SETUP_SCRIPT : undefined;
    if (setup) {
      log(`snapshot ${input.name}: running ${setup}`);
      const files = input.files ?? [];
      await writeSandboxFiles(sandbox, files);
      const env = await input.prepare?.(sandbox, input.env ?? {}, (message) => log(`snapshot ${input.name}: ${message}`));
      await exec(`sh ${setup}`, REPO_DIR, input.setupTimeoutMs ?? 20 * 60_000, env);
      await removeSandboxFiles(sandbox, files);
      await exec(`mkdir -p "$(git rev-parse --git-path info)" && ${EXCLUDE_SETUP_OUTPUT}`, REPO_DIR);
    }
    // The run's own credential must not outlive it in an image: each run sets its own again.
    await stripGitConfig(sandbox, input.origin);
    const image = await provider.snapshot(sandbox, input.name);
    return { image, commit, builtAt: now() };
  } finally {
    await sandbox.destroy().catch(() => {});
  }
}

async function stripGitConfig(sandbox: Sandbox, origin: Origin) {
  for (const key of Object.keys(origin.gitConfig ?? {})) {
    const r = await sandbox.exec(`git -C ${REPO_DIR} config --unset-all ${sh(key)}`);
    // 5: the key was not set. Anything else means it may still be in .git/config.
    if (r.exitCode !== 0 && r.exitCode !== 5) throw new Error(`could not remove ${key} from the snapshot's git config: ${r.stderr}`);
  }
  // Each checked-out submodule got the same lease, for the fetches made inside it.
  const subs = await sandbox.exec(stripSubmoduleConfigScript(origin), { cwd: REPO_DIR });
  if (subs.exitCode !== 0) throw new Error(`could not remove the run's git config from the snapshot's submodules: ${subs.stderr}`);
}

/** "owner/name" from an origin such as `http://git.gustwork.internal/owner/name.git`. */
export const repoOfOrigin = (origin: Origin): string => {
  try {
    return decodeURIComponent(new URL(origin.url).pathname).replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  } catch {
    return "";
  }
};
