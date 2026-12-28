"use client";

import { MAX_BUDGET_USD } from "@gustwork/core/budgets";
import { Plus } from "lucide-react";
import { useState } from "react";
import { createBudget } from "@/app/actions";
import { FormDialog } from "@/components/Dialog";
import { useHostTerms } from "@/components/HostTerms";
import { unpricedNote } from "@/lib/unpriced";

export interface ScopeOption {
  value: string; // "org", "team:<id>", "provider:<id>", "unit:<id>", "person:<id>"
  label: string;
  group: (typeof GROUPS)[number];
  spentUsd: number;
  lastMonthUsd: number;
  /** Null early in the month, when a forecast would be noise. */
  forecastUsd: number | null;
  /** Models that count toward it but have no price (gustwork#398). */
  unpriced: string[];
}

const GROUPS = ["Organization", "Business units", "Teams", "People", "Model providers"] as const;
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
/** Who "Notify" reaches besides admins, by what the budget covers (gustwork#224). */
const NOTIFY_LABEL: Record<ScopeOption["group"], string> = {
  Organization: "Team leads",
  "Business units": "The unit's admins",
  Teams: "Team leads",
  People: "The person and their team leads",
  "Model providers": "Team leads",
};

/** "New budget": scope, monthly amount with last month and forecast under it, alert levels, what happens at 100%. */
export function NewBudgetDialog({ scopes, unavailable, primary = true }: { scopes: ScopeOption[]; unavailable: string | null; primary?: boolean }) {
  const ht = useHostTerms();
  const [scope, setScope] = useState(scopes[0]?.value ?? "org");
  const [amount, setAmount] = useState("");
  const [blocks, setBlocks] = useState(false);
  const [counts, setCounts] = useState<"model" | "model_and_sandbox">("model");
  const current = scopes.find((s) => s.value === scope);
  const isProvider = current?.group === "Model providers";
  const below = current && blocks && amount !== "" && Number(amount) <= current.spentUsd;
  const unpriced = unpricedNote(current?.unpriced ?? [], !blocks ? "alerts" : isProvider ? "provider" : "blocks");

  return (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> New budget
        </>
      }
      triggerClassName={primary ? "btn btn-primary btn-md" : "btn btn-md"}
      unavailable={unavailable}
      title="New budget"
      description="Budgets are monthly and reset on the 1st (UTC)."
      submitLabel="Create budget"
      pendingLabel="Creating…"
      successMessage="Budget created"
      action={createBudget}
      onSuccess={() => {
        setAmount("");
        setBlocks(false);
        setCounts("model");
      }}
    >
      <label className="field">
        Scope
        <select name="scope" className="select" value={scope} onChange={(e) => setScope(e.target.value)}>
          {GROUPS.map((g) => {
            const opts = scopes.filter((s) => s.group === g);
            return opts.length ? (
              <optgroup key={g} label={g}>
                {opts.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </optgroup>
            ) : null;
          })}
        </select>
      </label>
      <label className="field">
        Monthly amount (USD)
        <input name="amount" type="number" min={1} max={MAX_BUDGET_USD} step={1} required className="input" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="2000" />
        {current && (
          <span className="hint">
            {current.label} spent {usd(current.lastMonthUsd)} last month.{" "}
            {current.forecastUsd === null ? `This month so far: ${usd(current.spentUsd)}.` : `Forecast for this month: ${usd(current.forecastUsd)}.`}
          </span>
        )}
      </label>
      {!isProvider && (
        <fieldset className="field choice">
          <legend>Counts</legend>
          <label className="choice-row">
            <input type="radio" name="counts" value="model" checked={counts === "model"} onChange={() => setCounts("model")} />
            <span>
              <strong>Model spend</strong>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="counts" value="model_and_sandbox" checked={counts === "model_and_sandbox"} onChange={() => setCounts("model_and_sandbox")} />
            <span>
              <strong>Model spend and sandbox time</strong>
              <span className="hint">Sandbox time counts at each run&apos;s hourly rate (Settings &gt; Environments), as each run attempt ends.</span>
            </span>
          </label>
        </fieldset>
      )}
      <fieldset className="field choice">
        <legend>Alert at</legend>
        <div className="row" style={{ gap: 16 }}>
          {[50, 80, 100].map((pct) => (
            <label key={pct} className="row" style={{ gap: 6 }}>
              <input type="checkbox" name="alertAt" value={pct} defaultChecked={pct !== 50} /> {pct}%
            </label>
          ))}
        </div>
        <span className="hint">Alerts also show as a banner to everyone the budget covers.</span>
      </fieldset>
      <fieldset className="field choice">
        <legend>Notify</legend>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" name="notifyLeads" defaultChecked /> {NOTIFY_LABEL[current?.group ?? "Teams"]}
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" name="notifyAdmins" /> Admins
        </label>
        <span className="hint">In their inbox, and by email and Slack as their notification settings say. Organization and provider budgets always tell admins.</span>
      </fieldset>
      <label className="field">
        Slack webhook
        <input name="slackWebhook" type="url" className="input code" placeholder="https://hooks.slack.com/services/…" autoComplete="off" />
        <span className="hint">Optional. Also posts each alert to this channel. Stored encrypted.</span>
      </label>
      <fieldset className="field choice">
        <legend>When reached</legend>
        <label className="choice-row">
          <input type="radio" name="whenReached" value="alert" checked={!blocks} onChange={() => setBlocks(false)} />
          <span>
            <strong>Keep working and send alerts</strong>
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="whenReached" value="block" checked={blocks} onChange={() => setBlocks(true)} />
          <span>
            <strong>{isProvider ? "Stop using this provider" : "Block new sessions and hand-offs"}</strong>
            <span className="hint">
              {isProvider
                ? "Calls go to the provider's fallback models (Models > Routing), or are refused if it has none."
                : `Runs in progress finish their current step, and ${ht.abbr === "MR" ? "an" : "a"} ${ht.abbr} stack pauses before its next ${ht.abbr}. Spend is checked every 15 seconds, so the total can go slightly over; at 105% the model gateway stops runs in progress too.`}
            </span>
          </span>
        </label>
      </fieldset>
      {unpriced && (
        <p className="warn-note" role="status">
          {unpriced}
        </p>
      )}
      {below && !isProvider && (
        <p className="warn-note" role="status">
          {current.label} has already spent {usd(current.spentUsd)} this month. New sessions and hand-offs stop as soon as you create this budget.
        </p>
      )}
    </FormDialog>
  );
}
