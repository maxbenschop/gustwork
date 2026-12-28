import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { noPrice, unpricedNote } from "./unpriced";

vi.mock("@/app/actions", () => ({ createBudget: async () => ({ ok: true }), setRunBudget: async () => ({ ok: true }) }));
vi.mock("@/app/(app)/admin/setup/actions", () => ({ setMonthlyBudget: async () => ({ ok: true }) }));
// The dialog and form shells need the browser: render what is inside them.
vi.mock("@/components/Dialog", () => ({ FormDialog: (p: { children: ReactNode }) => createElement("form", null, p.children) }));
vi.mock("@/components/forms", () => ({ ActionForm: (p: { children: ReactNode }) => createElement("form", null, p.children), SubmitButton: (p: { children: ReactNode }) => createElement("button", null, p.children) }));

describe("models without a price, where a limit in dollars is set (gustwork#398)", () => {
  it("names them, at most three", () => {
    expect(noPrice(["qwen3-coder"])).toBe("qwen3-coder has no price");
    expect(noPrice(["a", "b"])).toBe("a and b have no price");
    expect(noPrice(["a", "b", "c"])).toBe("a, b and c have no price");
    expect(noPrice(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 more have no price");
  });

  it("says what each kind of limit does with them", () => {
    expect(unpricedNote([], "alerts")).toBeNull();
    expect(unpricedNote(["qwen3-coder"], "alerts")).toBe("qwen3-coder has no price, so this budget doesn't count what it costs until its price is set under Models > Routing.");
    expect(unpricedNote(["a", "b"], "blocks")).toBe("a and b have no price, so this budget can't count or stop them. New work on them is refused until their prices are set under Models > Routing.");
    expect(unpricedNote(["qwen3-coder"], "provider")).toBe(
      "qwen3-coder has no price, so this budget can't count or stop it. Calls to it go to the provider's fallback models, or are refused if it has none, until its price is set under Models > Routing.",
    );
    expect(unpricedNote(["qwen3-coder"], "cap")).toBe("qwen3-coder has no price, so a cap in dollars can't count or stop it. New work on it is refused while a cap applies, until its price is set under Models > Routing.");
  });

  it("is on every form that sets one", async () => {
    const { NewBudgetDialog } = await import("@/app/(app)/admin/usage/NewBudgetDialog");
    const { RunCapForm } = await import("@/app/(app)/admin/usage/RunCapForm");
    const { BudgetSetup } = await import("@/components/setup/BudgetSetup");
    const scope = { value: "org", label: "Acme", group: "Organization" as const, spentUsd: 0, lastMonthUsd: 0, forecastUsd: null };
    const forms = (unpriced: string[]) => [
      createElement(NewBudgetDialog, { scopes: [{ ...scope, unpriced }], unavailable: null }),
      createElement(RunCapForm, { usd: null, ceilingUsd: null, unpriced }),
      createElement(BudgetSetup, { people: 1, model: "qwen3-coder", unpriced }),
    ];
    for (const form of forms(["qwen3-coder"])) expect(renderToStaticMarkup(form)).toContain("qwen3-coder has no price, so ");
    for (const form of forms([])) expect(renderToStaticMarkup(form)).not.toContain("has no price, so ");
  });
});
