import { ISSUE_STARTERS_LABELS, type IssueStarters } from "@gustwork/core";

/**
 * The radio rows of "Who can start work from issues" (gustwork#225),
 * shared by Admin → Policies (the default) and a workspace's settings (its own choice, with
 * `inherited` as a first row). `canLink` false: nobody can link a GitHub account on this Gustwork,
 * so the stricter choice would stop all work from GitHub issues; it stays selectable only where it
 * is already the choice.
 */
export function IssueStarterChoices({
  name,
  legend,
  value,
  inherited,
  canLink,
  disabled,
}: {
  name: string;
  legend: string;
  /** The stored choice; "" is the organization's setting (workspaces only). */
  value: IssueStarters | "";
  /** What the organization's setting is now. Given: offer it as the first row. */
  inherited?: IssueStarters;
  canLink: boolean;
  disabled?: boolean;
}) {
  const linkedOff = !canLink && value !== "linked";
  return (
    <fieldset className="field choice" disabled={disabled}>
      <legend>{legend}</legend>
      {inherited && (
        <label className="choice-row">
          <input type="radio" name={name} value="" defaultChecked={value === ""} />
          <span>
            <strong>Use the organization&rsquo;s setting</strong>
            <span className="hint">Now: {ISSUE_STARTERS_LABELS[inherited]}. Follows the organization when an admin changes it under Admin, Policies.</span>
          </span>
        </label>
      )}
      <label className="choice-row">
        <input type="radio" name={name} value="host" defaultChecked={value === "host"} />
        <span>
          <strong>{ISSUE_STARTERS_LABELS.host}</strong>
          <span className="hint">
            Anyone with write access to the repository can comment, and anyone with triage access can add a label, whether or not they have a Gustwork account. The run belongs to nobody, so the
            workspace&rsquo;s team decides what it may use.
          </span>
        </span>
      </label>
      <label className="choice-row" aria-disabled={linkedOff || undefined}>
        <input type="radio" name={name} value="linked" defaultChecked={value === "linked"} disabled={linkedOff} aria-describedby={canLink ? undefined : `${name}-unlinkable`} />
        <span>
          <strong>{ISSUE_STARTERS_LABELS.linked}</strong>
          <span className="hint">
            The person must have linked their GitHub account under Your account, be able to start work in the workspace, and have a role that allows it: Write and revise plans for{" "}
            <span className="code">plan</span> and <span className="code">fix</span>, Hand off to agents for <span className="code">implement</span> and <span className="code">fix-flaky</span>.
            The run is theirs. Anyone else starts nothing and gets one reply a day saying how to link.
          </span>
          {!canLink && (
            <span className="hint" id={`${name}-unlinkable`}>
              Nobody can link a GitHub account on this Gustwork yet, so this would stop all work from GitHub issues. Linking needs a GitHub App with a client secret on a self-hosted install.
            </span>
          )}
        </span>
      </label>
    </fieldset>
  );
}
