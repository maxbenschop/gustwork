"use client";

import { checkBranchPattern, exampleBranch } from "@gustwork/core/branch-pattern";
import { useId, useState } from "react";

/**
 * The agent branch pattern, on Admin → Policies (the organization's) and a workspace's
 * settings (its own, empty to inherit). Shows the branch a run would get as people type,
 * or why the pattern won't do; the server checks it again on save (#183).
 */
export function BranchPatternField({
  name = "branchPattern",
  label,
  value,
  inherited,
  parentPrefix,
  baseBranch,
  inheritNote,
}: {
  name?: string;
  label: string;
  /** The stored pattern; empty when this level inherits. */
  value: string;
  /** What applies when the field is empty: the organization's pattern, or the default. */
  inherited: string;
  /** What `{prefix}` stands for here. */
  parentPrefix?: string;
  baseBranch?: string;
  /** Says where the inherited pattern comes from. */
  inheritNote: string;
}) {
  const [draft, setDraft] = useState(value);
  const hintId = useId();
  const typed = draft.trim();
  const checked = checkBranchPattern(typed || inherited, { parentPrefix, baseBranch });
  return (
    <label className="field">
      {label}
      <input
        name={name}
        className="input code"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={inherited}
        maxLength={100}
        spellCheck={false}
        autoComplete="off"
        aria-describedby={hintId}
        aria-invalid={typed && !checked.ok ? true : undefined}
      />
      <span id={hintId} className="hint" aria-live="polite">
        {checked.ok ? (
          <>
            A run gets a branch like <span className="code">{exampleBranch(checked.pattern)}</span>. Agents may push only to branches that start with{" "}
            <span className="code">{checked.prefix}</span>.
          </>
        ) : (
          <span className="hint-bad">{checked.error}</span>
        )}{" "}
        Use {"{slug}"}, {"{issue}"} and {"{random}"} after fixed text. {typed ? null : inheritNote}
      </span>
    </label>
  );
}
