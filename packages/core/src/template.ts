import { readFile } from "node:fs/promises";
import { join, normalize } from "node:path";

/** Replaces {{name}} with vars[name]. Unknown names render as an empty string. */
export function render(template: string, vars: Record<string, string | undefined>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key: string) => vars[key] ?? "");
}

export type PromptLoader = (ref: string) => Promise<string>;

/**
 * "@agents/implement.md" loads from the prompts dir; anything else is an inline template.
 * Refs cannot escape the prompts dir.
 */
export function promptLoader(promptsDir: string): PromptLoader {
  return async (ref) => {
    if (!ref.startsWith("@")) return ref;
    const rel = normalize(ref.slice(1));
    if (rel.startsWith("..")) throw new Error(`prompt ref escapes prompts dir: ${ref}`);
    return readFile(join(promptsDir, rel), "utf8");
  };
}
