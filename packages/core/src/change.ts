import { codeHostTerms, type CodeHostKind, type CodeHostTerms } from "./code-host";

/*
 * One change across several repositories (gustwork#213). A plan's PR stack may name a repository
 * per step, from the workspaces linked to the one the plan was written in. The hand-off splits the
 * stack into legs, one per repository, in the plan's order. Each leg is an ordinary stack run in
 * that repository's workspace, with its own sandbox clone and its own git grant: it may push to
 * its repository only, and fetch the other repositories of the change. The worker starts a leg
 * when the one before it has opened its pull requests.
 *
 * The same module holds the rules for a workspace that pushes to a fork (`pushFork`).
 */

/** One repository's part of a change: the plan steps a run implements there. */
export interface ChangeLeg {
  workspaceId: string;
  /** The workspace's repository when the plan was handed off. */
  repo: string;
  /** The numbers of the plan's steps ("PR 2") this leg implements, in the plan's order. */
  steps: number[];
  branch: string;
  branchPrefix: string;
  environmentId: string | null;
  /** The base branch picked at hand-off, on the plan's own repository's leg when it differs from that workspace's. Every other leg builds on its workspace's base branch. */
  base?: string;
}

/** Stored on every run of a change, as `inputs.change`. */
export interface ChangeInput {
  /** The same on every run of the change. */
  id: string;
  /** Which leg this run implements: an index into `legs`. */
  leg: number;
  legs: ChangeLeg[];
  /** The repository the plan was written in: where a step that names none belongs. */
  home: string;
}

const isLeg = (v: unknown): v is ChangeLeg => {
  const l = v as Partial<ChangeLeg> | null;
  return (
    !!l &&
    typeof l === "object" &&
    typeof l.workspaceId === "string" &&
    typeof l.repo === "string" &&
    Array.isArray(l.steps) &&
    l.steps.every((n) => Number.isInteger(n)) &&
    typeof l.branch === "string" &&
    typeof l.branchPrefix === "string" &&
    (l.environmentId === null || typeof l.environmentId === "string") &&
    (l.base === undefined || typeof l.base === "string")
  );
};

/** The change a run belongs to, from its stored inputs. Undefined for a run in one repository, and for anything malformed. */
export function changeOf(inputs: Record<string, unknown> | null | undefined): ChangeInput | undefined {
  const c = inputs?.change as Partial<ChangeInput> | undefined;
  if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.home !== "string" || !Number.isInteger(c.leg) || !Array.isArray(c.legs) || !c.legs.every(isLeg)) return undefined;
  if (c.leg! < 0 || c.leg! >= c.legs.length) return undefined;
  return { id: c.id, leg: c.leg!, legs: c.legs, home: c.home };
}

/** "owner/name" as a code host names a repository (GitLab: any depth; Bitbucket Data Center: "~user/repo"). Nothing that climbs. */
const REPO_NAME = /^~?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.-]+){1,20}$/;

/** Whether `repo` is a repository path the gateway could serve. */
export function isRepoName(repo: string): boolean {
  return REPO_NAME.test(repo) && !repo.split("/").some((part) => /^\.+$/.test(part)) && !repo.endsWith(".git");
}

/**
 * The repository a plan step names: a line "Repository: owner/name" in its body (a list item,
 * bold or in backticks all read the same). Undefined when the step names none, which means the
 * repository the plan was written in.
 */
export function stepRepo(body: string): string | undefined {
  for (const line of body.split("\n")) {
    const m = /^\s*(?:[-*]\s+)?\**Repository\**\s*:\**\s*`?([^\s`*]+)`?\s*$/i.exec(line);
    if (m && isRepoName(m[1]!)) return m[1]!;
  }
  return undefined;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export type PlannedLegs = { legs: { repo: string; steps: number[] }[] } | { problem: string };

/**
 * Splits a plan's steps into legs: runs of consecutive steps in one repository, in the plan's
 * order. `home` is the repository of the workspace the plan was written in, `linked` the
 * repositories of the workspaces linked to it. A step may only name one of those, and a
 * repository's steps must sit together: each leg is one stack on one branch, so a repository that
 * came back after another one would need a second stack on top of pull requests still in review.
 */
export function planLegs(steps: { number: number; body: string }[], home: string, linked: readonly string[], words: Pick<CodeHostTerms, "abbr"> = codeHostTerms()): PlannedLegs {
  const legs: { repo: string; steps: number[] }[] = [];
  for (const step of steps) {
    const named = stepRepo(step.body);
    const repo = !named || same(named, home) ? home : linked.find((r) => same(r, named));
    if (!repo) {
      return {
        problem: `${words.abbr} ${step.number} names the repository ${named}, which isn't linked to this workspace. Link a workspace on ${named} in workspace settings → Linked workspaces, or change the plan.`,
      };
    }
    const last = legs.at(-1);
    if (last && same(last.repo, repo)) {
      last.steps.push(step.number);
      continue;
    }
    if (legs.some((l) => same(l.repo, repo))) {
      return {
        problem: `The steps in ${repo} are split up by ${words.abbr} ${last!.steps.at(-1)} in ${last!.repo}. Keep each repository's steps together in the plan: Gustwork works through one repository at a time.`,
      };
    }
    legs.push({ repo, steps: [step.number] });
  }
  return { legs };
}

/**
 * The other repositories a plan's steps name, in the plan's order. For a hand-off that starts one
 * run in the plan's own repository (from an issue, the short path): with any, that run would
 * implement another repository's steps in this one, so the hand-off is refused.
 */
export function otherRepos(steps: { body: string }[], home: string): string[] {
  const out: string[] = [];
  for (const s of steps) {
    const repo = stepRepo(s.body);
    if (repo && !same(repo, home) && !out.some((r) => same(r, repo))) out.push(repo);
  }
  return out;
}

/**
 * The steps a newer plan version adds that belong to this run: all of them for a run in one
 * repository, and for a leg of a change only the ones in its own repository. The other
 * repositories' new steps show on their own stacks.
 */
export function stepsOfLeg<T extends { body: string }>(change: ChangeInput | undefined, steps: T[]): T[] {
  if (!change) return steps;
  const mine = change.legs[change.leg]!.repo;
  return steps.filter((s) => same(stepRepo(s.body) ?? change.home, mine));
}

/**
 * The numbers of the plan steps that belong to `repo`, in the plan's order: what a leg that starts
 * now implements. Read from the plan the leg is given, not from the list stored at hand-off, so
 * steps a newer version added to a repository whose leg had not started are not lost.
 */
export function stepsIn(change: Pick<ChangeInput, "home">, steps: { number: number; body: string }[], repo: string): number[] {
  return steps.filter((s) => same(stepRepo(s.body) ?? change.home, repo)).map((s) => s.number);
}

/** The steps in a repository no leg of the change covers: a newer plan version added a repository after the hand-off. */
export function stepsOutside<T extends { body: string }>(change: ChangeInput, steps: T[]): (T & { repo: string })[] {
  return steps.flatMap((s) => {
    const repo = stepRepo(s.body) ?? change.home;
    return change.legs.some((l) => same(l.repo, repo)) ? [] : [{ ...s, repo }];
  });
}

/** The change with `numbers` added to the steps of the leg it is on: what a run that takes a newer plan version carries. */
export function withSteps(change: ChangeInput, numbers: number[]): ChangeInput {
  return { ...change, legs: change.legs.map((l, i) => (i === change.leg ? { ...l, steps: [...new Set([...l.steps, ...numbers])] } : l)) };
}

/** A pull request another leg of the change opened. */
export interface RelatedChange {
  repo: string;
  number: number;
  url: string;
  title: string;
}

/** "acme/api", "acme/api and acme/client", "acme/api, acme/client and acme/web". */
export function repoList(repos: readonly string[]): string {
  if (repos.length <= 1) return repos[0] ?? "";
  return `${repos.slice(0, -1).join(", ")} and ${repos.at(-1)}`;
}

const relatedLine = (r: RelatedChange, words: Pick<CodeHostTerms, "sigil">) => `- [${r.repo}${words.sigil}${r.number}](${r.url}): ${r.title}`;

/**
 * What a pull request of a change says about the rest of it, above its description: the
 * repositories the change spans, and the pull requests the earlier legs opened.
 */
export function changeNote(repos: readonly string[], related: readonly RelatedChange[], words: Pick<CodeHostTerms, "changes" | "sigil"> = codeHostTerms()): string {
  const head = `Part of one change across ${repoList(repos)}.`;
  if (!related.length) return head;
  return `${head} Related ${words.changes}:\n${related.map((r) => relatedLine(r, words)).join("\n")}`;
}

/** The comment an earlier leg's pull request gets when a later leg opens one: how the two link both ways. */
export function relatedComment(repos: readonly string[], opened: readonly RelatedChange[], words: Pick<CodeHostTerms, "change" | "changes" | "sigil"> = codeHostTerms()): string {
  return `Gustwork opened ${opened.length === 1 ? `a related ${words.change}` : `related ${words.changes}`} for the same change across ${repoList(repos)}:\n${opened.map((r) => relatedLine(r, words)).join("\n")}`;
}

/**
 * What the agent of a leg is told about the rest of the change: where the other repositories
 * are, that it may read them and never push to them, and what the earlier legs opened.
 */
export function changeBrief(o: { repo: string; others: readonly string[]; related: readonly (Pick<RelatedChange, "repo" | "number"> & { branch?: string })[]; origin: (repo: string) => string }): string {
  if (!o.others.length) return "";
  const lines = [
    `This plan is one change across several repositories. You are working in ${o.repo}; implement only the steps for it.`,
    `The other repositories of the change are read-only here. To look at one, clone it next to this checkout (never inside it):`,
    ...o.others.map((r) => `- ${r}: \`git clone ${o.origin(r)}\``),
    "Pushing to them is refused. Their steps are implemented by other runs.",
  ];
  if (o.related.length) {
    lines.push("Already opened for this change (not merged yet, so check out the branch to see the new code):");
    // No titles: this goes into the prompt as Gustwork's own words (TRUSTED_VARS), and a title is whatever a model wrote.
    for (const r of o.related) lines.push(`- ${r.repo}#${r.number}${r.branch ? `, branch \`${r.branch}\`` : ""}`);
  }
  return lines.join("\n");
}

/** What the planner is told about linked repositories: how a step names one. */
export function linkedReposBrief(home: string, linked: readonly string[]): string {
  if (!linked.length) return "";
  return [
    `This workspace is linked to other repositories: ${linked.join(", ")}. One plan may span them.`,
    `A step that changes another repository than ${home} starts its list with the line "Repository: owner/name" (exactly one repository per step).`,
    "Keep each repository's steps next to each other, in the order they must land (the provider of an API before its callers).",
    "Steps without that line are in this repository.",
  ].join("\n");
}

/** The fork a workspace pushes to, when it names a usable one that isn't the repository itself. */
/**
 * A stack can't be opened from a fork (gustwork#213): the pull request for step 2 merges into step
 * 1's branch, which is only in the fork, and a code host takes a base branch in the repository the
 * pull request is opened in. One step is one pull request against the real base, which works.
 */
export function forkStackProblem(ws: { repo: string; pushFork?: string | null }, steps: number, words: { change: string; changes: string }): string | null {
  const fork = pushForkOf(ws);
  if (!fork || steps <= 1) return null;
  return `${ws.repo} pushes its branches to the fork ${fork}, and a stack of ${words.changes} can't be opened from a fork: each ${words.change} after the first would merge into a branch that is only in the fork. Put the ${steps} steps for ${ws.repo} in one step of the plan, or turn off "Push to a fork" for that workspace.`;
}

export function pushForkOf(ws: { repo: string; pushFork?: string | null }): string | undefined {
  const fork = ws.pushFork?.trim();
  if (!fork || !isRepoName(fork) || same(fork, ws.repo)) return undefined;
  return fork;
}

/** Why a typed fork can't be saved, or null. Empty is fine: it turns the setting off. */
export function checkPushFork(repo: string, typed: string): string | null {
  const fork = typed.trim();
  if (!fork) return null;
  if (!isRepoName(fork)) return "Name the fork as the code host does: owner/name.";
  if (same(fork, repo)) return "That is this workspace's own repository. Name a fork of it, or leave the field empty.";
  return null;
}

/**
 * The code hosts whose adapter opens a change from a fork (`Forge.forks`): the others pass the
 * conformance suite with "fork-head" skipped, and a workspace on them can't be set to push to one.
 */
export const FORK_HOST_KINDS: readonly CodeHostKind[] = ["github", "gitlab"];

/** How many workspaces one workspace may link: a change touches a handful of repositories, not a fleet. */
export const MAX_LINKED_WORKSPACES = 10;
