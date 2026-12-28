"use client";

import { MAX_BUDGET_USD } from "@gustwork/core/budgets";
import { BUDGET_WORKING_DAYS, formatEstimate, handOffCost, suggestMonthlyBudget } from "@gustwork/core/setup";
import Link from "next/link";
import { useState } from "react";
import { setMonthlyBudget } from "@/app/(app)/admin/setup/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { unpricedNote } from "@/lib/unpriced";

const usd = (n: number) => `$${n.toLocaleString("en-US")}`;

/**
 * Setup, "Set a monthly budget" (gustwork#197): the amount is suggested from how many people will hand
 * work to agents and the model they use, and follows the team size until someone types an amount.
 */
export function BudgetSetup({ people, model, unpriced }: { people: number; model: string | null; unpriced: string[] }) {
  const [size, setSize] = useState(String(people));
  const [typed, setTyped] = useState<string | null>(null);
  const each = model ? handOffCost(model) : null;
  const suggested = suggestMonthlyBudget(Number(size) || 1, model);
  const amount = typed ?? (suggested === null ? "" : String(suggested));
  const uncounted = unpricedNote(unpriced, "alerts");

  return (
    <ActionForm action={setMonthlyBudget} success="Budget saved" keepValues inlineError className="setup-form">
      <label className="field">
        People who will hand work to agents
        <input type="number" min={1} step={1} className="input" style={{ maxWidth: 120 }} value={size} onChange={(e) => setSize(e.target.value)} />
        <span className="hint">Only used to suggest an amount. The budget covers the whole organization.</span>
      </label>
      <label className="field">
        How much may agents spend a month? (USD)
        <input name="amount" type="number" min={1} max={MAX_BUDGET_USD} step={1} required className="input" style={{ maxWidth: 160 }} value={amount} onChange={(e) => setTyped(e.target.value)} placeholder="500" />
        <span className="hint">
          {suggested !== null && each !== null
            ? `Suggested: ${usd(suggested)}. That is one plan and hand-off per person per working day (${BUDGET_WORKING_DAYS} a month) on ${model}, about ${formatEstimate(each)} each at list prices with its review, before prompt caching.`
            : model
              ? `Gustwork has no list price for ${model}, so it can't suggest an amount.`
              : "Add a model first to get a suggested amount."}
        </span>
      </label>
      {uncounted && <p className="warn-note">{uncounted}</p>}
      <p className="hint">
        You get an alert at 80% and at 100%, and agents keep working. To stop new work at 100%, or to add budgets per team, open{" "}
        <Link href="/admin/usage" className="link">
          Usage
        </Link>
        .
      </p>
      <div className="row">
        <SubmitButton pendingLabel="Saving…">
          Save budget
        </SubmitButton>
      </div>
    </ActionForm>
  );
}
