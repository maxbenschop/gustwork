import { resolve } from "node:path";

/**
 * A directory at the monorepo root that the worker reads too (blueprints/, prompts/).
 * The web app runs from apps/web, so the root is two levels up. The marker keeps the
 * bundler from tracing the whole repository into .next/standalone: the Dockerfile copies
 * these directories into the image itself.
 */
function repoDir(envValue: string | undefined, fallback: string): string {
  return resolve(/* turbopackIgnore: true */ process.cwd(), "../..", envValue ?? fallback);
}

/** GUSTWORK_BLUEPRINTS_DIR, or blueprints/ at the repository root. */
export const blueprintsDir = () => repoDir(process.env.GUSTWORK_BLUEPRINTS_DIR, "blueprints");

/** prompts/reviewers/ under GUSTWORK_PROMPTS_DIR, or under prompts/ at the repository root. */
export const reviewerPromptsDir = () => resolve(repoDir(process.env.GUSTWORK_PROMPTS_DIR, "prompts"), "reviewers");
