import { DEFAULT_AUTO_REVIEW, type CodeHostTerms } from "@gustwork/core";
import { hostTerms } from "@/lib/code-host";
import { reviewCostHint } from "@/lib/auto-review";

/** Which pull requests a workspace reviews automatically, in the order the select lists them. */
export const autoReviewModes = (t: CodeHostTerms) =>
  [
    { value: "all", label: `Every ${t.change}` },
    { value: "agent", label: `Only ${t.changes} from agents` },
    { value: "none", label: "None" },
  ] as const;

/**
 * The automatic review question when a workspace is created (the new workspace dialog and
 * setup's first workspace), with what one review costs on the model it would run on (gustwork#194).
 */
export async function AutoReviewChoice({ teamId = null }: { teamId?: string | null }) {
  const [t, cost] = await Promise.all([hostTerms(), reviewCostHint(teamId)]);
  return (
    <label className="field">
      Automatic reviews
      <select name="autoReview" className="select" defaultValue={DEFAULT_AUTO_REVIEW.mode}>
        {autoReviewModes(t).map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>
      <span className="hint">
        {cost ? `${cost} ` : ""}You can change this later in the workspace&apos;s settings.
      </span>
    </label>
  );
}
