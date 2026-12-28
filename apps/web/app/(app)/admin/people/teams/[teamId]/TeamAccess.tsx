import type { ResourceKind, TeamAccessConfig } from "@gustwork/core";
import { setTeamAccess } from "@/app/actions";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import { ActionForm, SubmitButton } from "@/components/forms";

export interface AccessResource {
  id: string;
  name: string;
  detail: string;
  /** Turned off for the whole org; that always wins. */
  off?: boolean;
}

const SECTIONS: { kind: ResourceKind; title: string; noun: string; empty: string }[] = [
  { kind: "models", title: "Models", noun: "model providers", empty: "No model providers yet." },
  { kind: "environments", title: "Environments", noun: "environments", empty: "No environments yet." },
  { kind: "tools", title: "Tools", noun: "tool servers", empty: "No tool servers yet." },
];

/**
 * Team > Access: per kind, "Everything in Acme" (the default) or "Only selected".
 * Works without JavaScript: the checkboxes are ignored while "Everything" is picked.
 */
export function TeamAccess(props: {
  teamId: string;
  teamName: string;
  orgName: string;
  access: TeamAccessConfig;
  resources: Record<ResourceKind, AccessResource[]>;
  /** Why the current person can't change access; null when they can. */
  readOnly: string | null;
  /** For a business unit's Sharing section: its own action, intro and label for "everything". */
  action?: (fd: FormData) => ReturnType<typeof setTeamAccess>;
  intro?: string;
  everything?: string;
}) {
  return (
    <section aria-labelledby="access-title">
      <h2 id="access-title" className="sr-only">
        Access
      </h2>
      <p className="muted" style={{ marginBottom: 16 }}>
        {props.intro ?? `What runs in ${props.teamName}'s workspaces may use, whoever starts them. Turning something off for the whole organization always wins.`}
      </p>
      <ActionForm action={props.action ?? setTeamAccess.bind(null, props.teamId)} success="Access saved" inlineError keepValues className="stack">
        {SECTIONS.map(({ kind, title, noun, empty }) => {
          const list = props.access[kind];
          const selected = new Set(list ?? []);
          const rows = props.resources[kind];
          return (
            <fieldset key={kind} className="access-group" disabled={!!props.readOnly}>
              <legend className="perm-group-head">
                <h3>{title}</h3>
              </legend>
              <div className="row" style={{ gap: 20, flexWrap: "wrap" }}>
                <label className="row" style={{ gap: 6 }}>
                  <input type="radio" name={`${kind}Mode`} value="all" defaultChecked={list == null} /> {props.everything ?? `Everything in ${props.orgName}`}
                </label>
                <label className="row" style={{ gap: 6 }}>
                  <input type="radio" name={`${kind}Mode`} value="selected" defaultChecked={list != null} /> Only selected {noun}
                </label>
              </div>
              {rows.length === 0 ? (
                <p className="dim">{empty}</p>
              ) : (
                <div className="table-wrap access-list">
                  <table className="table">
                    <thead>
                      <tr>
                        <th style={{ width: 40 }}>
                          <span className="sr-only">Allowed</span>
                        </th>
                        <th>Name</th>
                        <th>Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.id}>
                          <td>
                            <input
                              type="checkbox"
                              name={kind}
                              value={r.id}
                              defaultChecked={list == null || selected.has(r.id)}
                              aria-label={`Allow ${r.name} for ${props.teamName}`}
                            />
                          </td>
                          <td className="strong">
                            {r.name} {r.off && <Badge tone="neutral">Off for everyone</Badge>}
                          </td>
                          <td className="muted truncate code" style={{ maxWidth: 360 }}>
                            {r.detail}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </fieldset>
          );
        })}
        <div className="row">
          {props.readOnly ? (
            <Unavailable reason={props.readOnly} className="btn btn-md" inline>
              Save access
            </Unavailable>
          ) : (
            <SubmitButton pendingLabel="Saving…">Save access</SubmitButton>
          )}
        </div>
      </ActionForm>
    </section>
  );
}
