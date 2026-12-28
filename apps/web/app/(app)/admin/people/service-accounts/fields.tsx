import { SERVICE_SCOPES } from "@/lib/service-scopes";

/** Name, owner team and scopes: the same fields for New service account and Edit. */
export function ServiceAccountFields({ teams, name = "", ownerTeamId, scopes = [] }: { teams: { id: string; name: string }[]; name?: string; ownerTeamId?: string | null; scopes?: readonly string[] }) {
  return (
    <>
      <label className="field">
        Name
        <input name="name" className="input" placeholder="Deploy system" defaultValue={name} required maxLength={100} autoComplete="off" />
      </label>
      <label className="field">
        Owner team
        <select name="ownerTeamId" className="select" required defaultValue={ownerTeamId ?? ""}>
          <option value="" disabled>
            Choose a team
          </option>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <span className="hint">The team that answers for it. If the team is deleted, the account is disabled.</span>
      </label>
      <fieldset className="field choice">
        <legend>What it can do</legend>
        {SERVICE_SCOPES.map((s) => (
          <label key={s.id} className="choice-row">
            <input type="checkbox" name="scope" value={s.id} defaultChecked={scopes.includes(s.id)} />
            <span>
              <strong>{s.label}</strong>
              <span className="hint">
                <code>{s.id}</code>: {s.route}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
    </>
  );
}
