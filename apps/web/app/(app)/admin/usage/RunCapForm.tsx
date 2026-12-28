"use client";

import { MAX_BUDGET_USD } from "@gustwork/core/budgets";
import { setRunBudget } from "@/app/actions";
import { ActionForm, SubmitButton } from "@/components/forms";
import { unpricedNote } from "@/lib/unpriced";

/** "Cap per run" on Admin → Usage (gustwork#197): the organization's dollar cap on one run, under the install's ceiling. */
export function RunCapForm({ usd, ceilingUsd, unpriced }: { usd: number | null; ceilingUsd: number | null; unpriced: string[] }) {
  const note = unpricedNote(unpriced, "cap");
  return (
    <ActionForm action={setRunBudget} success="Cap per run saved" keepValues inlineError className="stack" style={{ gap: 12 }}>
      <label className="field">
        Most one run may spend (USD)
        <input
          name="runBudgetUsd"
          type="number"
          min={1}
          max={ceilingUsd === null ? MAX_BUDGET_USD : Math.floor(ceilingUsd)}
          step={1}
          className="input"
          style={{ maxWidth: 160 }}
          defaultValue={usd ?? ""}
          placeholder={ceilingUsd === null ? "No dollar cap" : String(ceilingUsd)}
        />
        <span className="hint">
          {ceilingUsd === null
            ? "Leave empty for no dollar cap. Spend is estimated from provider prices, so a model without one can't be used while there is a cap."
            : `Leave empty to use this install's cap of $${ceilingUsd.toLocaleString("en-US")}, which is also the most you can enter (GUSTWORK_RUN_BUDGET_USD).`}
        </span>
      </label>
      {note && <p className="warn-note">{note}</p>}
      <div className="row">
        <SubmitButton className="btn btn-md" pendingLabel="Saving…">
          Save cap
        </SubmitButton>
      </div>
    </ActionForm>
  );
}
