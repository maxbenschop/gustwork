import { parse } from "yaml";
import { z } from "zod";
import { parseWorkspacePaths, pathsOverlap } from "./checkout";
import { parseIgnoredChecks } from "./ci";
import { pullRequestsSchema, type PullRequestsConfig } from "./pr-conventions";
import { testsSchema, type TestsConfig } from "./test-select";

/**
 * A repo's local checks, from `.gustwork/config.yml` on its base branch:
 * fast deterministic commands (lint, typecheck, format, targeted tests) that
 * run in the sandbox before every push, so trivial failures never cost a CI
 * round. `autofix` commands run first and never fail the run.
 */
export const CONFIG_FILE = ".gustwork/config.yml";
/** The config file a repo with these files uses, if it has one. */
export const configFileIn = (files: readonly string[]): string | undefined => (files.includes(CONFIG_FILE) ? CONFIG_FILE : undefined);
/** Used as the only check when a repo has no config file but has this script (from before config files). */
export const LEGACY_LINT_SCRIPT = ".gustwork/lint.sh";

const command = z.union([
  z
    .string()
    .min(1)
    .transform((run) => ({ run, name: undefined as string | undefined, timeoutSeconds: undefined as number | undefined, paths: undefined as string[] | undefined })),
  z.object({
    name: z.string().min(1).optional(),
    run: z.string().min(1),
    timeoutSeconds: z.number().positive().max(3600).optional(),
    /** The directories this command is for: only workspaces that cover one of them (or the whole repository) run it. */
    paths: z
      .array(z.string().min(1))
      .min(1)
      .transform((paths, ctx) => {
        try {
          return parseWorkspacePaths(paths);
        } catch (err) {
          ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) });
          return z.NEVER;
        }
      })
      .optional(),
  }),
]);

/** `ci` in `.gustwork/config.yml`: what the CI loop leaves alone in this repository (gustwork#210). */
const ciSchema = z.strictObject({
  /** Check name patterns never waited for or fixed, with `*` for any run of characters. */
  ignoreChecks: z
    .array(z.string())
    .default([])
    .transform((patterns, ctx) => {
      try {
        return parseIgnoredChecks(patterns);
      } catch (err) {
        ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) });
        return z.NEVER;
      }
    }),
});

const configSchema = z
  .object({
    autofix: z.array(command).default([]),
    checks: z.array(command).default([]),
    /** Test selection: run only the tests the change affects (test-select.ts). */
    tests: testsSchema.optional(),
    /** The repository's pull request conventions (pr-conventions.ts). */
    pullRequests: pullRequestsSchema.optional(),
    ci: ciSchema.optional(),
  })
  .strict();

export interface CheckCommand {
  name: string;
  run: string;
  timeoutSeconds: number;
  /** Directories the command is for (`scopeChecks`). Unset: every workspace of the repository runs it. */
  paths?: string[];
}

export interface ChecksConfig {
  autofix: CheckCommand[];
  checks: CheckCommand[];
  tests?: TestsConfig;
  pullRequests?: PullRequestsConfig;
  ci?: { ignoreChecks: string[] };
}

export const DEFAULT_CHECK_TIMEOUT_SECONDS = 300;

/** Parses `.gustwork/config.yml`. An empty file means no checks. Throws on anything invalid. */
export function parseChecksConfig(source: string): ChecksConfig {
  const raw = parse(source) ?? {};
  const cfg = configSchema.parse(raw);
  const named = (list: z.infer<typeof command>[]) =>
    list.map((c) => ({
      name: c.name ?? c.run.split(/\s+/).slice(0, 3).join(" "),
      run: c.run,
      timeoutSeconds: c.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS,
      ...(c.paths ? { paths: c.paths } : {}),
    }));
  return { autofix: named(cfg.autofix), checks: named(cfg.checks), ...(cfg.tests ? { tests: cfg.tests } : {}), ...(cfg.pullRequests ? { pullRequests: cfg.pullRequests } : {}), ...(cfg.ci ? { ci: cfg.ci } : {}) };
}

/**
 * The commands a workspace with directories runs (gustwork#206): those without `paths`, and those
 * whose `paths` overlap one of the workspace's (the same directory, one inside the other). A
 * workspace without directories covers the whole repository and runs everything.
 */
export function scopeChecks(config: ChecksConfig, workspacePaths: readonly string[]): { config: ChecksConfig; skipped: string[] } {
  if (!workspacePaths.length) return { config, skipped: [] };
  const skipped: string[] = [];
  const keep = (list: CheckCommand[]) =>
    list.filter((c) => {
      const mine = !c.paths || c.paths.some((p) => workspacePaths.some((w) => pathsOverlap(p, w)));
      if (!mine) skipped.push(c.name);
      return mine;
    });
  return { config: { ...config, autofix: keep(config.autofix), checks: keep(config.checks) }, skipped };
}
