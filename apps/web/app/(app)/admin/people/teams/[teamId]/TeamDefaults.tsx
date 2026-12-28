import type { TeamDefaults as Defaults } from "@gustwork/core";
import { setTeamDefaults } from "@/app/actions";
import { Unavailable } from "@/components/Unavailable";
import { ActionForm, SubmitButton } from "@/components/forms";

interface Option {
  value: string;
  label: string;
}

/**
 * Team > Defaults (gustwork#220): what the team's workspaces start from. Pickers preselect these;
 * people can still pick anything the team's Access allows. Each field needs its own permission:
 * a field the person can't change is disabled with the reason, and the form leaves it as it is.
 */
export function TeamDefaults(props: {
  teamId: string;
  teamName: string;
  defaults: Defaults;
  /** Only what the team's Access allows. */
  models: Option[];
  environments: Option[];
  reviewers: string[];
  /** The organization's default environment, for the "Organization default" option. */
  orgEnvironment: string | null;
  /** Why the person can't change each field; null when they can. */
  denied: { model: string | null; environment: string | null; execution: string | null; reviewers: string | null };
}) {
  const { defaults, denied } = props;
  const readOnly = denied.model && denied.environment && denied.execution && denied.reviewers ? denied.model : null;
  // A default the team may no longer use stays visible, marked, so saving doesn't drop it unseen.
  const staleModel = defaults.model && !props.models.some((m) => m.value === defaults.model) ? defaults.model : null;
  const staleEnv = defaults.environmentId && !props.environments.some((e) => e.value === defaults.environmentId) ? defaults.environmentId : null;
  return (
    <section aria-labelledby="defaults-title">
      <h2 id="defaults-title" className="sr-only">
        Defaults
      </h2>
      <p className="muted" style={{ marginBottom: 16 }}>
        What {props.teamName}&rsquo;s workspaces start from. Hand-offs, sessions and reviews preselect these, and people can still pick anything the team&rsquo;s Access allows.
      </p>
      <ActionForm action={setTeamDefaults.bind(null, props.teamId)} success="Defaults saved" inlineError keepValues className="stack" style={{ maxWidth: 560 }}>
        <label className="field">
          Model
          <select name="model" className="select" defaultValue={defaults.model ?? ""} disabled={!!denied.model} aria-describedby="defaults-model-hint">
            <option value="">Organization default (first available model)</option>
            {staleModel && <option value={staleModel}>{staleModel.split("::")[1] ?? staleModel} (not in Access, skipped)</option>}
            {props.models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
          <span className="hint" id="defaults-model-hint">
            {denied.model ?? "Only models the team's Access allows."}
          </span>
        </label>
        <label className="field">
          Environment
          <select name="environment" className="select" defaultValue={defaults.environmentId ?? ""} disabled={!!denied.environment} aria-describedby="defaults-env-hint">
            <option value="">Organization default{props.orgEnvironment ? ` (${props.orgEnvironment})` : ""}</option>
            {staleEnv && <option value={staleEnv}>A removed or no longer allowed environment (skipped)</option>}
            {props.environments.map((e) => (
              <option key={e.value} value={e.value}>
                {e.label}
              </option>
            ))}
          </select>
          <span className="hint" id="defaults-env-hint">
            {denied.environment ?? "The sandbox image hand-offs start in."}
          </span>
        </label>
        <fieldset className="field choice" disabled={!!denied.execution} aria-describedby="defaults-execution-hint">
          <legend>Hand-off blueprint</legend>
          <label className="choice-row">
            <input type="radio" name="execution" value="" defaultChecked={!defaults.execution} />
            <span>
              <strong>Organization default</strong>
              <span className="hint">A pull request stack.</span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="execution" value="stack" defaultChecked={defaults.execution === "stack"} />
            <span>
              <strong>As a pull request stack</strong>
              <span className="hint">One pull request per step in the plan, each on top of the previous one.</span>
            </span>
          </label>
          <label className="choice-row">
            <input type="radio" name="execution" value="single" defaultChecked={defaults.execution === "single"} />
            <span>
              <strong>As one pull request</strong>
              <span className="hint">Everything in a single branch and pull request.</span>
            </span>
          </label>
          <span className="hint" id="defaults-execution-hint">
            {denied.execution ?? "A plan with one step is always one pull request."}
          </span>
        </fieldset>
        <fieldset className="field" disabled={!!denied.reviewers} aria-describedby="defaults-reviewers-hint" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ marginBottom: 6 }}>Reviewers</legend>
          <input type="hidden" name="reviewersField" value="1" />
          {props.reviewers.length === 0 ? (
            <p className="dim">No reviewers yet.</p>
          ) : (
            props.reviewers.map((r) => (
              <label key={r} className="row" style={{ gap: 6 }}>
                <input type="checkbox" name="reviewers" value={r} defaultChecked={!!defaults.reviewers?.includes(r)} /> <span className="code">{r}</span>
              </label>
            ))
          )}
          <span className="hint" id="defaults-reviewers-hint">
            {denied.reviewers ?? "For workspaces that haven't chosen their own. None checked: the blueprint's reviewers. Reviewers the organization requires always run."}
          </span>
        </fieldset>
        <div className="row">
          {readOnly ? (
            <Unavailable reason={readOnly} className="btn btn-md" inline>
              Save defaults
            </Unavailable>
          ) : (
            <SubmitButton pendingLabel="Saving…">Save defaults</SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
