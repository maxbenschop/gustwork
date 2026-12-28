/**
 * "Owner" in the dialogs that add a model provider, environment, tool server or team
 * (docs/business-units.md): the organization, or one of the business units the person manages.
 * Nothing is shown while there is only one possible owner; a unit's admin with one unit sends it hidden.
 */
export function OwnerField({ addTo, noun }: { addTo: { organization: boolean; units: { id: string; name: string }[] }; noun: string }) {
  if (!addTo.units.length) return null;
  if (!addTo.organization && addTo.units.length === 1) return <input type="hidden" name="unitId" value={addTo.units[0]!.id} />;
  return (
    <label className="field">
      Owner
      <select name="unitId" className="select" defaultValue={addTo.organization ? "" : addTo.units[0]!.id}>
        {addTo.organization && <option value="">Organization</option>}
        {addTo.units.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </select>
      <span className="hint">A business unit&rsquo;s {noun} is used and managed by that unit only.</span>
    </label>
  );
}
