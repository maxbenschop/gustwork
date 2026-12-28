import { formatUsd, handoffExecution, repoList, type HandoffExecution } from "@gustwork/core";
import { ArrowLeftRight, CircleAlert } from "lucide-react";
import { branchSuggestions, handOff } from "@/app/actions";
import { hostTerms } from "@/lib/code-host";
import { HARNESS_LABEL } from "@/lib/labels";
import type { ModelOption } from "@/lib/models";
import { BaseBranchField } from "./BaseBranchField";
import { FormDialog } from "./Dialog";
import { ApproverShortage, type Shortage } from "./session/ApproverShortage";

export interface EnvironmentOption {
  id: string;
  name: string;
  isDefault: boolean;
}

/** Whether this version may be handed off, from the workspace's approval rule. */
export interface HandoffGate {
  met: boolean;
  /** "Version 4 needs 1 more approval" */
  title: string;
  /** "Ben approved. Request review from one more person." */
  detail: string;
  /** Set when nobody could give the missing approval: shown instead of `detail`. */
  shortage?: Shortage | null;
  /** Set when the person may hand off without approval, with a reason. */
  canOverride: boolean;
  /** The latest version, when this one is older. */
  latestVersion?: number;
}

/**
 * "Hand off to agent": starts an implementation run for one plan version.
 * The trigger stays enabled when approvals are missing, so the dialog can say what is missing.
 */
export async function HandoffDialog(props: {
  versionId: string;
  version: number;
  workspaceId: string;
  /** The workspace's base branch: what the dialog proposes (gustwork#207). */
  baseBranch: string;
  /** The base this plan was asked to be handed off against from outside (`gustwork handoff --base`): proposed instead. */
  askedBase?: string;
  /** Only what the workspace's team may use (lib/policy.ts). */
  models: ModelOption[];
  environments: EnvironmentOption[];
  /** From recent hand-offs' gateway costs; null with too few to go on. */
  estimate?: { low: number; high: number; runs: number } | null;
  /** What stops a single run ("A run stops at $25 or 6,000,000 tokens, whichever comes first."); null when nothing does. */
  cap?: string | null;
  variant?: "primary" | "outline";
  unavailable?: string | null;
  gate?: HandoffGate;
  /** The steps the plan's PR stack has: a plan with one step (or none) defaults to one pull request (gustwork#195). */
  steps?: number;
  /** The workspace team's default hand-off blueprint (gustwork#220); null: a stack. */
  execution?: HandoffExecution | null;
  /** The workspace's repository: what the base branch is a branch of. */
  repo?: string;
  /**
   * Set when the plan has steps in other repositories (gustwork#213): the repositories in the
   * order they are worked through, or why the plan can't be handed off as it is.
   */
  across?: { repos: string[] } | { problem: string };
  /** The workspace's code host (`workspaces.code_host`), for its words (gustwork#212). */
  codeHost?: string | null;
}) {
  const repos = props.across && "repos" in props.across ? props.across.repos : undefined;
  const problem = props.across && "problem" in props.across ? props.across.problem : undefined;
  const single = handoffExecution(props.steps, props.execution) === "single";
  const defaultEnv = props.environments.find((e) => e.isDefault) ?? props.environments[0];
  const gate = props.gate;
  const blocked = !!gate && !gate.met;
  const override = blocked && gate.canOverride;
  const t = await hostTerms({ codeHost: props.codeHost ?? null });
  const an = t.abbr === "MR" ? "an" : "a";
  const asked = props.askedBase && props.askedBase !== props.baseBranch ? props.askedBase : undefined;
  const noticeId = `handoff-gate-${props.variant ?? "primary"}-${props.versionId}`;
  return (
    <FormDialog
      trigger={
        <>
          <ArrowLeftRight size={14} strokeWidth={2.25} /> Hand off to agent
        </>
      }
      triggerDisabled={props.models.length === 0}
      unavailable={props.unavailable}
      triggerClassName={props.variant === "outline" ? "btn btn-md" : "btn btn-primary btn-md"}
      title="Hand off plan to an agent"
      description={`A new agent will be created in this workspace. It implements version ${props.version} of the plan in a fresh sandbox, opens draft ${t.changes}, gets one attempt to fix failing CI per ${t.change}, and asks you if it gets stuck. You approve every merge.`}
      submitLabel={override ? "Hand off without approval" : "Hand off"}
      pendingLabel="Handing off…"
      submitDisabled={(blocked && !override) || !!problem}
      submitDescribedBy={blocked || problem ? noticeId : undefined}
      notice={
        problem ? (
          <div className="banner" data-tone="warn" id={noticeId} style={{ marginBottom: 0 }}>
            <CircleAlert size={16} aria-hidden="true" style={{ flex: "none", marginTop: 2 }} />
            <div>
              <strong>This plan can&apos;t be handed off as it is</strong>
              {problem}
            </div>
          </div>
        ) : blocked ? (
          <div className="banner" data-tone="warn" id={noticeId} style={{ marginBottom: 0 }}>
            <CircleAlert size={16} aria-hidden="true" style={{ flex: "none", marginTop: 2 }} />
            <div>
              <strong>{gate.title}</strong>
              {gate.shortage ? <ApproverShortage shortage={gate.shortage} /> : gate.detail}
            </div>
          </div>
        ) : undefined
      }
      action={handOff.bind(null, props.versionId)}
      activity={{ kind: "handing_off" }}
    >
      {override && (
        <label className="field">
          Reason
          <input type="hidden" name="override" value="1" />
          <textarea name="reason" className="textarea" required placeholder="Sev-2 fix, Ben is out until Monday." />
          <span className="hint">Required. Saved to the audit log and shown in the run's timeline.</span>
        </label>
      )}
      {gate?.latestVersion !== undefined && (
        <label className="choice-row">
          <input type="checkbox" name="confirmOlder" required />
          <span>
            <strong>Hand off Version {props.version}, not the latest</strong>
            <span className="hint">Version {gate.latestVersion} is newer. The agent implements Version {props.version}.</span>
          </span>
        </label>
      )}
      <label className="field">
        Instructions for the agent
        <textarea name="instructions" className="textarea" placeholder={`Review the plan and make it more complete before starting. Work through the ${t.abbr} stack until each ${t.abbr} is green.`} />
        <span className="hint">Optional. Added on top of the plan.</span>
      </label>
      <BaseBranchField
        name="base"
        defaultValue={asked ?? props.baseBranch}
        suggest={branchSuggestions.bind(null, props.workspaceId)}
        hint={`The agent branches from here and opens its ${t.changes} against it. ${repos && props.repo ? `Applies to ${props.repo}; each other repository uses its own workspace's base branch. ` : ""}${asked ? `This plan was sent in for ${asked}. ` : ""}The workspace's base branch is ${props.baseBranch}.`}
      />
      {repos && (
        <div className="field">
          <input type="hidden" name="execution" value="stack" />
          Repositories
          <ol className="hint" style={{ margin: 0, paddingLeft: 18 }}>
            {repos.map((r) => (
              <li key={r}>
                <span className="code">{r}</span>
              </li>
            ))}
          </ol>
          <span className="hint">
            {repos.length > 1
              ? `One change across ${repoList(repos)}, in this order: ${an} ${t.abbr} stack per repository, each started when the one before it is in review. The ${t.changes} link each other.`
              : `Every step of this plan is in ${repos[0]}: the agent works there, in that repository's workspace.`}
          </span>
        </div>
      )}
      <fieldset className="field choice" hidden={!!repos} disabled={!!repos}>
        <legend>How to execute</legend>
        <label className="choice-row">
          <input type="radio" name="execution" value="stack" defaultChecked={!single} />
          <span>
            <strong>
              As {an} {t.abbr} stack
            </strong>
            <span className="hint">One {t.change} per step in the plan, each on top of the previous one.</span>
          </span>
        </label>
        <label className="choice-row">
          <input type="radio" name="execution" value="single" defaultChecked={single} />
          <span>
            <strong>As one {t.change}</strong>
            <span className="hint">Everything in a single branch and {t.change}.</span>
          </span>
        </label>
      </fieldset>
      <div className="row" style={{ gap: 12, alignItems: "start", flexWrap: "wrap" }}>
        <label className="field grow">
          Model
          <select name="model" defaultValue={props.models[0]?.value} className="select" style={{ width: "100%" }}>
            {props.models.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label className="field grow">
          Environment
          <select name="environment" defaultValue={defaultEnv?.id ?? ""} className="select" style={{ width: "100%" }}>
            {props.environments.length === 0 && <option value="">Default sandbox</option>}
            {props.environments.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field grow">
          Agent
          <select name="harness" defaultValue="auto" className="select" style={{ width: "100%" }}>
            {Object.entries(HARNESS_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {(props.estimate || props.cap) && (
        <p className="hint">
          {props.estimate && `Estimated cost: ${formatUsd(props.estimate.low)} to ${formatUsd(props.estimate.high)}, from the last ${props.estimate.runs} runs. `}
          {props.cap}
        </p>
      )}
    </FormDialog>
  );
}
