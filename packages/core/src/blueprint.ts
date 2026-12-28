import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMap, isNode, LineCounter, parseDocument, type Document } from "yaml";
import { z } from "zod";
import type { Forge } from "./ports";
import { toolsSchema } from "./tools";

/**
 * A blueprint is a workflow written as data: deterministic steps (clone, run,
 * push, open a PR, wait for CI) mixed with agent steps (implement, fix CI).
 * Deterministic steps never call a model, which saves tokens and removes
 * chances for the agent to go wrong.
 */

const base = { id: z.string().min(1) };
/** Reviewer presets map to files in prompts/reviewers/, so the name must stay a plain file name. */
const reviewerName = z.string().regex(/^[a-z0-9-]+$/, "reviewer names use lowercase letters, digits and dashes");

const outputSchema = z.strictObject({
  kind: z.enum(["message", "plan"]),
  /** "stdout" or "file:<path relative to the repo>" */
  from: z.string().default("stdout"),
});

export const stepSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("provision"), image: z.string().optional() }),
  z.strictObject({ ...base, kind: z.literal("clone"), createBranch: z.boolean().default(false) }),
  z.strictObject({
    ...base,
    kind: z.literal("agent"),
    /** Inline template, or "@agents/<file>.md" to load a preset from the prompts dir. */
    prompt: z.string().min(1),
    output: outputSchema.optional(),
    timeoutMinutes: z.number().positive().default(60),
    /** MCP servers (and tools on them) the agent may use in this step. See tools.ts. */
    tools: toolsSchema,
  }),
  z.strictObject({
    ...base,
    kind: z.literal("docs"),
    /**
     * Searches the workspace's connected docs sources and copies the best pages to
     * `.gustwork/docs/` in the repo. Sets `{{docs}}` to the list of pages for the prompt.
     */
    query: z.string().default("{{question}}"),
    limit: z.number().int().min(1).max(20).default(6),
  }),
  z.strictObject({ ...base, kind: z.literal("run"), cmd: z.string().min(1), allowFail: z.boolean().default(false) }),
  z.strictObject({
    ...base,
    kind: z.literal("checks"),
    /**
     * Runs the repo's autofix commands, then its checks, from `.gustwork/config.yml`.
     * Failures go back to the agent once with this prompt, then the run moves on.
     */
    fixPrompt: z.string().default("@agents/fix-checks.md"),
    /** How long the agent may work on those failures. */
    fixTimeoutMinutes: z.number().positive().default(60),
  }),
  z.strictObject({ ...base, kind: z.literal("push"), message: z.string().default("gustwork: apply changes") }),
  z.strictObject({
    ...base,
    kind: z.literal("open_pr"),
    title: z.string().min(1),
    body: z.string().default(""),
    draft: z.boolean().default(true),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("ci_loop"),
    /** Number of CI runs before handing back to a human. 2 = first run, one fix attempt, second run. */
    maxRounds: z.number().int().min(1).max(5).default(2),
    fixPrompt: z.string().default("@agents/fix-ci.md"),
    /** Run the repo's local checks (and their one fix attempt) after each CI fix, before pushing it. */
    checks: z.boolean().default(true),
    /** How long to wait for one CI run. */
    timeoutMinutes: z.number().positive().default(45),
    /** How long the agent may work on each fix, and again on local checks that fail after it. */
    fixTimeoutMinutes: z.number().positive().default(60),
    pollSeconds: z.number().positive().default(20),
    tools: toolsSchema,
  }),
  z.strictObject({
    ...base,
    kind: z.literal("stack"),
    /**
     * Implements the plan's PR stack one pull request at a time: each PR gets its own
     * branch stacked on the previous one, its own draft PR, CI loop and review.
     */
    prompt: z.string().default("@agents/implement-pr.md"),
    /** Run the repo's local checks (and their one fix attempt) before each push. */
    checks: z.boolean().default(true),
    /** Extra shell command run before each push, after the checks. Its exit code is ignored. */
    lint: z.string().optional(),
    maxRounds: z.number().int().min(1).max(5).default(2),
    reviewers: z.array(reviewerName).default([]),
    /** How long the agent may work on one PR at a time: on implementing it, and on each fix of its checks or CI. */
    timeoutMinutes: z.number().positive().default(90),
    ciTimeoutMinutes: z.number().positive().default(45),
    pollSeconds: z.number().positive().default(20),
    tools: toolsSchema,
  }),
  z.strictObject({
    ...base,
    /**
     * Moves a stack's open PRs off a PR that merged on the forge: each is rebased onto the
     * branch the merged one went into and force-pushed, and its PR is pointed at that branch.
     * A conflict stops the run with the PR marked Needs you. Reads the stack from the run's inputs.
     */
    kind: z.literal("restack"),
  }),
  z.strictObject({
    ...base,
    /**
     * Addresses review feedback on the pull request the run was started for (`prNumber`, on the
     * run's branch): reads the open review threads people started, gives them to the agent, runs
     * the local checks, pushes new commits on top of the branch (never a force-push), answers each
     * thread with what changed and waits for CI. It never resolves a thread. See feedback.ts.
     */
    kind: z.literal("address"),
    prompt: z.string().default("@agents/address-feedback.md"),
    /** Run the repo's local checks (and their one fix attempt) before the push. */
    checks: z.boolean().default(true),
    /** CI runs after the push before handing back to a human, as `ci_loop`. */
    maxRounds: z.number().int().min(1).max(5).default(2),
    /** How long the agent may work on the feedback, and on each fix of the checks or CI after it. */
    timeoutMinutes: z.number().positive().default(60),
    ciTimeoutMinutes: z.number().positive().default(45),
    pollSeconds: z.number().positive().default(20),
    tools: toolsSchema,
  }),
  z.strictObject({
    ...base,
    /**
     * Builds a coverage map for test selection: runs `tests.map` from `.gustwork/config.yml`,
     * which writes which files each test touched to `$GUSTWORK_TEST_MAP_PATH`, and stores it
     * for the checked-out commit. See docs/test-selection.md.
     */
    kind: z.literal("test_map"),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("review"),
    /** Names of presets in prompts/reviewers/, e.g. ["security", "tests"]. */
    reviewers: z.array(reviewerName).min(1),
  }),
]);

export const blueprintSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9-]+$/, "use lowercase letters, digits and dashes"),
  description: z.string().default(""),
  /** What the blueprint is for, shown in the UI. */
  use: z.enum(["research", "plan", "implement", "review"]),
  /**
   * The whole run's time limit, across restarts. Runs that reach it stop with
   * a clear reason. At most a day: run jobs expire after that.
   */
  timeoutMinutes: z.number().positive().max(1440).default(720),
  /** The team that maintains it, shown in the UI. Free text, e.g. "payments-platform". */
  owner: z.string().min(1).optional(),
  /**
   * Block every push whose changes (against the base branch) delete, skip, retry or weaken
   * tests; the run stops as "needs human" instead. See test-guard.ts.
   */
  protectTests: z.boolean().default(false),
  steps: z.array(stepSchema).min(1),
});

export type Step = z.infer<typeof stepSchema>;
export type Blueprint = z.infer<typeof blueprintSchema>;

const AGENT_STEPS = new Set<Step["kind"]>(["agent", "checks", "ci_loop", "stack", "address"]);
/** Whether a blueprint starts an agent, so its model must be one agents can run on (`agentProblem`). A review step only asks the model. */
export const usesAgent = (bp: Pick<Blueprint, "steps">) => bp.steps.some((s) => AGENT_STEPS.has(s.kind));

/** Where teams keep their own blueprints in a connected repository. */
export const REPO_BLUEPRINTS_DIR = ".gustwork/blueprints";
/** Runs of a repository's blueprint store `repo:<name>`, so they never shadow a server blueprint. */
export const REPO_BLUEPRINT_PREFIX = "repo:";
export const isBlueprintFile = (name: string) => /\.ya?ml$/.test(name);

/** One thing wrong with a blueprint file, 1-based like an editor shows it. */
export interface BlueprintProblem {
  line: number;
  column: number;
  message: string;
}

export type BlueprintCheck = { ok: true; blueprint: Blueprint } | { ok: false; problems: BlueprintProblem[] };

export interface CheckOptions {
  /**
   * "repo" for blueprints read from a connected repository. Anyone who can push
   * there writes them, so they may not pick the sandbox image: the workspace's
   * environment does.
   */
  origin?: "server" | "repo";
}

type Path = (string | number)[];

/** Validates a blueprint and reports every problem with the line it is on. */
export function checkBlueprint(source: string, opts: CheckOptions = {}): BlueprintCheck {
  const lines = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  if (doc.errors.length) {
    return {
      ok: false,
      problems: doc.errors.map((e) => {
        const pos = e.linePos?.[0] ?? lines.linePos(e.pos[0]);
        return { line: pos.line, column: pos.col, message: e.code === "MULTIPLE_DOCS" ? "a file holds one blueprint; remove the extra ---" : e.message.split("\n")[0]!.replace(/ at line \d+, column \d+:?$/, "") };
      }),
    };
  }
  const at = (path: Path, message: string, key?: string): BlueprintProblem => ({ ...locate(doc, lines, path, key), message });

  const result = blueprintSchema.safeParse(doc.toJS());
  if (!result.success) {
    const problems = result.error.issues.flatMap((issue): BlueprintProblem[] => {
      const path = issue.path.filter((p): p is string | number => typeof p !== "symbol");
      if (issue.code === "unrecognized_keys") {
        return issue.keys.map((k) => at(path, `${label([...path, k])}: unknown option "${k}"`, k));
      }
      if (issue.code === "invalid_union" && "discriminator" in issue && issue.discriminator === "kind") {
        const kindPath = path.at(-1) === "kind" ? path : [...path, "kind"];
        return [at(kindPath, `${label(kindPath)}: must be one of ${STEP_KINDS.join(", ")}`)];
      }
      if (!path.length) return [at(path, "a blueprint is a YAML mapping with name, use and steps")];
      const missing = issue.code === "invalid_type" && !doc.hasIn(path);
      return [at(path, `${label(path)}: ${missing ? "is required" : issue.message}`)];
    });
    return { ok: false, problems: problems.sort((a, b) => a.line - b.line || a.column - b.column) };
  }

  const bp = result.data;
  const problems: BlueprintProblem[] = [];
  const ids = new Set<string>();
  bp.steps.forEach((s, i) => {
    if (ids.has(s.id)) problems.push(at(["steps", i, "id"], `steps[${i}].id: duplicate step id "${s.id}"`));
    ids.add(s.id);
    const servers = new Set<string>();
    ("tools" in s ? s.tools : []).forEach((t, j) => {
      if (servers.has(t.server)) problems.push(at(["steps", i, "tools", j], `steps[${i}].tools[${j}]: tool server "${t.server}" is listed twice`));
      servers.add(t.server);
    });
    if (opts.origin === "repo" && s.kind === "provision" && s.image !== undefined) {
      problems.push(at(["steps", i, "image"], `steps[${i}].image: blueprints in a repository can't choose the sandbox image; the workspace's environment does`));
    }
  });
  return problems.length ? { ok: false, problems } : { ok: true, blueprint: bp };
}

const STEP_KINDS = stepSchema.options.map((o) => o.shape.kind.value);

const label = (path: Path) => path.map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${p}` : p)).join("");

/** The node at `path` (or its key, or the nearest ancestor that exists), as a line and column. */
function locate(doc: Document, lines: LineCounter, path: Path, key?: string) {
  for (let n = path.length; n >= 0; n--) {
    const node = n === 0 ? doc.contents : doc.getIn(path.slice(0, n), true);
    if (!isNode(node) || !node.range) continue;
    if (n === path.length && key !== undefined && isMap(node)) {
      const pair = node.items.find((p) => isNode(p.key) && (p.key as { value?: unknown }).value === key);
      if (isNode(pair?.key) && pair.key.range) return pos(lines, pair.key.range[0]);
    }
    return pos(lines, node.range[0]);
  }
  return { line: 1, column: 1 };
}

const pos = (lines: LineCounter, offset: number) => {
  const p = lines.linePos(offset);
  return { line: p.line, column: p.col };
};

/** Every MCP server a blueprint's steps use. */
export function blueprintToolServers(bp: Blueprint): string[] {
  return [...new Set(bp.steps.flatMap((s) => ("tools" in s ? s.tools.map((t) => t.server) : [])))];
}

/** "file:line:column: message" per problem, the format editors and CI logs link up. */
export const formatProblems = (file: string, problems: BlueprintProblem[]) => problems.map((p) => `${file}:${p.line}:${p.column}: ${p.message}`).join("\n");

export function parseBlueprint(source: string, opts: CheckOptions = {}): Blueprint {
  const res = checkBlueprint(source, opts);
  if (!res.ok) throw new Error(`invalid blueprint:\n${formatProblems("blueprint", res.problems)}`);
  return res.blueprint;
}

export interface BlueprintFile {
  /** Path as shown to people, e.g. ".gustwork/blueprints/upgrade.yaml". */
  path: string;
  source: string;
}

export interface CheckedBlueprintFile {
  path: string;
  /** Set when the file parsed far enough to have one. */
  name?: string;
  blueprint?: Blueprint;
  problems: BlueprintProblem[];
}

/** Checks a directory's worth of blueprints, including that no two share a name. */
export function checkBlueprintFiles(files: BlueprintFile[], opts: CheckOptions = {}): CheckedBlueprintFile[] {
  const seen = new Map<string, string>();
  return [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => {
      const res = checkBlueprint(f.source, opts);
      if (!res.ok) return { path: f.path, problems: res.problems };
      const name = res.blueprint.name;
      const first = seen.get(name);
      if (first !== undefined) {
        const lines = new LineCounter();
        const doc = parseDocument(f.source, { lineCounter: lines });
        return { path: f.path, name, problems: [{ ...locate(doc, lines, ["name"]), message: `name: "${name}" is already used by ${first}` }] };
      }
      seen.set(name, f.path);
      return { path: f.path, name, blueprint: res.blueprint, problems: [] };
    });
}

export interface RepoBlueprintFile extends CheckedBlueprintFile {
  source: string;
}

/** Reads and checks the blueprints a repository keeps in `.gustwork/blueprints/` at `ref`. */
export async function readRepoBlueprints(forge: Pick<Forge, "readFiles">, repo: string, ref: string): Promise<RepoBlueprintFile[]> {
  const files = await forge.readFiles({ repo, ref, dir: REPO_BLUEPRINTS_DIR, match: isBlueprintFile });
  const sources = new Map(files.map((f) => [f.path, f.content]));
  return checkBlueprintFiles(files.map((f) => ({ path: f.path, source: f.content })), { origin: "repo" }).map((c) => ({ ...c, source: sources.get(c.path)! }));
}

export async function readBlueprintFiles(dir: string): Promise<BlueprintFile[]> {
  const names = (await readdir(dir)).filter(isBlueprintFile);
  return Promise.all(names.map(async (f) => ({ path: join(dir, f), source: await readFile(join(dir, f), "utf8") })));
}

export async function loadBlueprints(dir: string, opts: CheckOptions = {}): Promise<Map<string, Blueprint>> {
  const out = new Map<string, Blueprint>();
  const checked = checkBlueprintFiles(await readBlueprintFiles(dir), opts);
  const bad = checked.filter((c) => c.problems.length);
  if (bad.length) throw new Error(`invalid blueprints:\n${bad.map((c) => formatProblems(c.path, c.problems)).join("\n")}`);
  for (const c of checked) out.set(c.blueprint!.name, c.blueprint!);
  return out;
}
