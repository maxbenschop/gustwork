import { changeRefNumber, type CodeHost, type Forge, type ForgeInsights, type RetryOptions } from "@gustwork/core";
import type { ForgeWorld } from "./index";
import { FakeHost } from "./model";

/** The files every conformance repository starts with. */
export const SEED_FILES = { "README.md": "# Demo\n", "docs/guide.md": "# Guide\n", "docs/notes.txt": "notes\n" } as const;

/**
 * A `ForgeWorld` over the in-memory host: what a forge package passes to
 * `forgeConformance` together with its own stand-in for the host's API.
 */
export function fakeWorld(input: {
  host: FakeHost;
  /** The repository to create, e.g. "acme/api" or "acme/platform/api". */
  repo: string;
  forge: Forge & Partial<ForgeInsights>;
  codeHost?: CodeHost;
  /** A person on the host who reviews and comments. */
  reviewer?: string;
  /** A fork of `repo` to create, for the adapters that open changes from one (`forks`): "gustwork-bot/api". */
  fork?: string;
  /** Overrides for hosts whose refs differ from what the in-memory host serves (Azure DevOps' merge refs). */
  refs?: Pick<ForgeWorld, "resolveRef" | "parents">;
}): ForgeWorld {
  const { host } = input;
  const reviewer = input.reviewer ?? "priya";
  const repo = host.repo(input.repo, { ...SEED_FILES });
  const fork = input.fork ? host.fork(input.repo, input.fork) : undefined;
  const change = (pr: number) => {
    const c = repo.change(pr);
    if (!c) throw new Error(`no change ${pr}`);
    return c;
  };
  return {
    forge: input.forge,
    codeHost: input.codeHost,
    repo: input.repo,
    base: repo.defaultBranch,
    // The same shape as `repo`, with its last part changed: a path the host accepts, that names nothing.
    missingRepo: input.repo.replace(/[^/]+$/, "nothing-here"),
    push: async (branch, files, from) => repo.commit(branch, files, "change", from),
    ...(fork ? { fork: { repo: fork.path, push: async (branch: string, files: Record<string, string>, from?: string) => fork.commit(branch, files, "change", from) } } : {}),
    ci: async (sha, name, state, log) => repo.setCheck(sha, name, state, log),
    requireChecks: async (branch, names) => void (names.length ? repo.required.set(branch, [...names]) : repo.required.delete(branch)),
    review: async (pr, verdict) => {
      const c = change(pr);
      c.reviews.push({ by: reviewer, bot: false, state: verdict === "approve" ? "approved" : "changes_requested", sha: c.headSha, at: host.tick(), body: "" });
      return reviewer;
    },
    comment: async (pr, body, on) => {
      change(pr).comments.push({ id: host.nextId(), by: reviewer, body, ...(on ? { path: on.path, line: on.line } : {}) });
      return reviewer;
    },
    resolveThread: async (pr, body) => {
      const first = change(pr).comments.find((k) => k.body === body && k.replyTo === undefined);
      if (!first) throw new Error(`no thread starting with "${body}" on change ${pr}`);
      first.resolved = true;
    },
    merge: async (pr) => void repo.merge(change(pr)),
    isDraft: async (pr) => change(pr).draft,
    labels: async (pr) => [...change(pr).labels],
    reviewers: async (pr) => [...change(pr).reviewers],
    person: host.users.includes(reviewer) ? reviewer : host.users[0],
    reopen: async (pr) => repo.reopen(change(pr)),
    deleteBranch: async (branch) => void repo.branches.delete(branch),
    resolveRef: async (ref) => {
      const number = changeRefNumber(ref);
      return number ? repo.change(number)?.headSha : repo.resolve(ref.replace(/^refs\/heads\//, ""))?.sha;
    },
    ...input.refs,
  };
}

/**
 * A host that can be told to refuse requests for a while, for the rate limit case: wrap a
 * stand-in's `fetch` in it, give the adapter `fetch` and `retry`, and the world `rateLimit`.
 * The adapter's waits are recorded instead of slept through.
 */
export function rateLimited(inner: typeof fetch): { fetch: typeof fetch; retry: RetryOptions; rateLimit: NonNullable<ForgeWorld["rateLimit"]> } {
  let left = 0;
  let after = 0;
  let refused = 0;
  const waits: number[] = [];
  return {
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (left <= 0) return inner(input, init);
      left--;
      refused++;
      return new Response(JSON.stringify({ message: "Too Many Requests" }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(after) } });
    }) as typeof fetch,
    retry: { sleep: async (ms) => void waits.push(ms) },
    rateLimit: (times, retryAfterSeconds) => {
      left = times;
      after = retryAfterSeconds;
      refused = 0;
      waits.length = 0;
      return { refused: () => refused, waited: () => [...waits] };
    },
  };
}
