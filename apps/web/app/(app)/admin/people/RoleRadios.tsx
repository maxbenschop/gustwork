import type { RoleOption } from "@/lib/people";

/** A radio list of roles with descriptions; roles you can't hand out are disabled with the reason. */
export function RoleRadios({ options, defaultValue, idPrefix = "role" }: { options: RoleOption[]; defaultValue: string; idPrefix?: string }) {
  return (
    <fieldset className="field choice">
      <legend>Role</legend>
      {options.map((r) => (
        <label key={r.key} className="choice-row" aria-disabled={r.denied ? true : undefined}>
          <input type="radio" name="role" value={r.key} defaultChecked={r.key === defaultValue} disabled={!!r.denied} aria-describedby={`${idPrefix}-${r.key}`} />
          <span>
            <strong>{r.name}</strong>
            <span id={`${idPrefix}-${r.key}`} className="hint">
              {r.denied ?? r.description}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
