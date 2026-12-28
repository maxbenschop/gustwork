/**
 * Page test for the hand-off dialog (gustwork#220): it preselects the workspace team's default
 * model, environment and hand-off blueprint, and falls back to the organization's. The options are
 * built the way the session page builds them (`applyTeamDefaults`, as in lib/policy.ts).
 */
import { applyTeamDefaults, type TeamDefaults } from "@gustwork/core";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/app/actions", () => ({ handOff: async () => ({ ok: true }), branchSuggestions: async () => [] }));
vi.mock("@/lib/code-host", async () => {
  const { codeHostTerms } = await import("@gustwork/core");
  return { hostTerms: async () => codeHostTerms("github") };
});
// The dialog shell needs the browser (showModal, toasts, presence): render its form as it would open.
vi.mock("./Dialog", () => ({
  FormDialog: (p: { title: string; notice?: ReactNode; children: ReactNode }) => createElement("form", { "aria-label": p.title }, p.notice, p.children),
}));
vi.mock("./BaseBranchField", () => ({ BaseBranchField: (p: { name: string; defaultValue: string }) => createElement("input", { name: p.name, defaultValue: p.defaultValue }) }));

const { HandoffDialog } = await import("./HandoffDialog");

const MODELS = [
  { value: "anthropic::claude-sonnet-5-5", label: "claude-sonnet-5-5 (Anthropic)" },
  { value: "vllm::llama-4", label: "llama-4 (Self-hosted)" },
];
const ENVIRONMENTS = [
  { id: "env-node", name: "node", isDefault: true },
  { id: "env-locked", name: "locked-down", isDefault: false },
];

async function render(defaults: TeamDefaults | null, steps = 3) {
  const { models, environments } = applyTeamDefaults(MODELS, ENVIRONMENTS, defaults);
  const html = renderToStaticMarkup(
    await HandoffDialog({ versionId: "v1", version: 2, workspaceId: "w1", baseBranch: "main", models, environments, steps, execution: defaults?.execution }),
  );
  const selected = (name: string) => new RegExp(`<select name="${name}"[^>]*>.*?</select>`, "s").exec(html)?.[0].match(/<option[^>]*selected=""[^>]*value="([^"]*)"|<option[^>]*value="([^"]*)"[^>]*selected=""/)?.slice(1).find(Boolean);
  const checked = /<input[^>]*name="execution"[^>]*>/g;
  const execution = [...html.matchAll(checked)].map((m) => m[0]).find((t) => t.includes('checked=""'))?.match(/value="([^"]*)"/)?.[1];
  return { model: selected("model"), environment: selected("environment"), execution };
}

describe("hand-off dialog", () => {
  it("preselects the team's default model, environment and hand-off blueprint", async () => {
    expect(await render({ model: "vllm::llama-4", environmentId: "env-locked", execution: "single" })).toEqual({ model: "vllm::llama-4", environment: "env-locked", execution: "single" });
  });

  it("preselects the organization's defaults when the team has none", async () => {
    expect(await render(null)).toEqual({ model: "anthropic::claude-sonnet-5-5", environment: "env-node", execution: "stack" });
  });

  it("falls back to the organization's when the team's default is no longer in its Access", async () => {
    expect(await render({ model: "anthropic::gone", environmentId: "env-gone" })).toEqual({ model: "anthropic::claude-sonnet-5-5", environment: "env-node", execution: "stack" });
  });

  it("hands a one-step plan off as one pull request, whatever the team's default", async () => {
    expect((await render({ execution: "stack" }, 1)).execution).toBe("single");
  });
});
