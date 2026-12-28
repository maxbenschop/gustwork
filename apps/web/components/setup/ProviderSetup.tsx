"use client";

import { PROVIDER_PRESETS, estimateRunCost, formatEstimate } from "@gustwork/core/setup";
import { CircleCheck, CircleAlert, LoaderCircle } from "lucide-react";
import { useActionState, useState } from "react";
import { addProvider } from "@/app/actions";
import { testProvider, type ConnectionTest } from "@/app/(app)/admin/setup/actions";
import { CloudProviderFields } from "@/components/CloudProviderFields";
import { useAction } from "@/components/forms";

/**
 * Pick a preset, fill in the key, test it, then save. Saving works without a passing test.
 * Every field is controlled: React resets a form's uncontrolled fields once its action has run,
 * which would empty the key after "Test connection" and make the admin type it again to save.
 */
export function ProviderSetup({ hosted }: { hosted?: boolean } = {}) {
  const [presetId, setPresetId] = useState("anthropic");
  const preset = PROVIDER_PRESETS.find((p) => p.id === presetId)!;
  const [name, setName] = useState(preset.name);
  const [baseUrl, setBaseUrl] = useState(preset.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState(preset.models);
  const [result, test, testing] = useActionState<ConnectionTest | null, FormData>(testProvider, null);
  const cost = estimateRunCost(models.split(",")[0] ?? "");
  const save = useAction();

  return (
    <form
      className="setup-form"
      key={presetId}
      onSubmit={(e) => {
        // "Test connection" has its own formAction, which React runs. Saving goes through useAction,
        // so a failed save shows its error and keeps what was typed.
        const submitter = (e.nativeEvent as SubmitEvent).submitter;
        if (submitter?.hasAttribute("data-test")) return;
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        save.run(() => addProvider(fd), { success: "Provider added" });
      }}
    >
      <fieldset className="preset-list">
        <legend className="field-label">Provider</legend>
        {PROVIDER_PRESETS.map((p) => (
          <label key={p.id} className="preset" data-disabled={!p.available || undefined} title={p.available ? undefined : p.hint}>
            <input
              type="radio"
              name="preset"
              value={p.id}
              checked={p.id === presetId}
              disabled={!p.available}
              onChange={() => {
                setPresetId(p.id);
                setName(p.name);
                setBaseUrl(p.baseUrl);
                setApiKey("");
                setModels(p.models);
              }}
            />
            <span>{p.name}</span>
            {!p.available && <span className="faint">Not yet</span>}
          </label>
        ))}
      </fieldset>
      <input type="hidden" name="kind" value={preset.kind} />
      {preset.kind === "api" ? (
        <>
          <input type="hidden" name="protocol" value={preset.protocol} />
          <div className="row" style={{ gap: 12, alignItems: "start" }}>
            <label className="field grow">
              Name
              <input name="name" className="input" value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label className="field grow">
              Base URL
              <input name="baseUrl" className="input code" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required />
            </label>
          </div>
          <label className="field">
            API key
            <input name="apiKey" type="password" autoComplete="off" className="input" value={apiKey} onChange={(e) => setApiKey(e.target.value)} required={preset.keyRequired} />
            <span className="hint">{preset.hint} The key is encrypted and can't be viewed again.</span>
          </label>
        </>
      ) : (
        <>
          <label className="field">
            Name
            <input name="name" className="input" value={name} onChange={(e) => setName(e.target.value)} required />
            <span className="hint">{preset.hint}</span>
          </label>
          <CloudProviderFields kind={preset.kind} hosted={hosted} />
        </>
      )}
      <label className="field">
        Models
        <input name="models" className="input code" value={models} onChange={(e) => setModels(e.target.value)} placeholder="Model names, comma separated" required />
        <span className="hint">
          Exactly as the provider names them. The first one is used for the test.
          {cost && ` Rough cost on ${cost.model}: about ${formatEstimate(cost.plan)} per plan, up to ${formatEstimate(cost.implement)} per implementation run, before prompt caching.`}
        </span>
      </label>
      {result && (
        <p className="test-result" data-ok={result.ok} role="status">
          {result.ok ? <CircleCheck size={16} /> : <CircleAlert size={16} />}
          <span>{result.message}</span>
        </p>
      )}
      <div className="row">
        <button type="submit" formAction={test} formNoValidate data-test className="btn btn-md" disabled={testing}>
          {testing && <LoaderCircle size={14} className="spin" />} Test connection
        </button>
        <button type="submit" className="btn btn-md btn-primary" disabled={save.pending}>
          Save provider
        </button>
      </div>
    </form>
  );
}
