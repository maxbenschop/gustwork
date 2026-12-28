import { canIn, GUEST_LEVEL_LABELS, MAX_PATH_SCOPES, suggestGuests, type GuestLevel, type WorkspaceGuest } from "@gustwork/core";
import { teams, type workspaces } from "@gustwork/db";
import { asc, eq } from "drizzle-orm";
import { addWorkspaceGuest, removeWorkspaceGuest, updateWorkspaceGuest } from "@/app/actions";
import { FormDialog } from "@/components/Dialog";
import { RemoveGuestButton } from "@/components/GuestTeamsClient";
import { Badge } from "@/components/StatusPill";
import { Unavailable } from "@/components/Unavailable";
import type { CurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";

type Workspace = typeof workspaces.$inferSelect & { teamName?: string | null; guests?: readonly WorkspaceGuest[] };

/**
 * "Guest teams" (gustwork#221): other teams that work in this
 * repository. Shown to everyone who can see the workspace; only people who manage it change it.
 */
export async function GuestTeamsSettings({ ws, me, blocked }: { ws: Workspace; me: CurrentUser; blocked: string | null }) {
  const guests = ws.guests ?? [];
  const allTeams = await db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, me.organizationId)).orderBy(asc(teams.name));
  const taken = [ws.teamId, ...guests.map((g) => g.teamId)].filter((id): id is string => !!id);
  // A business unit's admin adds only their own unit's teams, as addWorkspaceGuest checks.
  const addable = blocked ? [] : allTeams.filter((t) => !taken.includes(t.id) && canIn(me, "manage_workspaces", { teamId: t.id }));
  const suggestions = blocked || !ws.codeowners ? [] : suggestGuests(ws.codeowners, addable, taken);
  const owner = ws.teamName ?? "the owning team";
  return (
    <section className="section" aria-labelledby="ws-guests">
      <h2 className="section-title" id="ws-guests">
        Guest teams
      </h2>
      <p className="section-desc">
        Other teams that work in this repository. Their members see this workspace, its sessions and plans. With Plan and hand off they can also start work, which uses their own
        team&rsquo;s models and budget instead of {owner}&rsquo;s. Paths limit which files their agents may change.
      </p>

      {guests.length === 0 ? (
        <p className="muted" style={{ marginBottom: 12 }}>
          No guest teams. Only {owner} and admins see this workspace.
        </p>
      ) : (
        <div className="table-wrap" style={{ marginBottom: 12 }}>
          <table className="table">
            <caption className="sr-only">Guest teams of {ws.name}</caption>
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col">Access</th>
                <th scope="col">Paths</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {guests.map((g) => (
                <tr key={g.teamId}>
                  <td>{g.teamName}</td>
                  <td>
                    <Badge tone={g.level === "hand_off" ? "info" : "neutral"}>{GUEST_LEVEL_LABELS[g.level]}</Badge>
                  </td>
                  <td>{g.paths.length ? <PathList paths={g.paths} /> : <span className="muted">Whole repository</span>}</td>
                  <td>
                    <div className="row" style={{ gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
                      <FormDialog
                        trigger="Edit"
                        triggerClassName="btn"
                        unavailable={blocked}
                        title={`${g.teamName} in ${ws.name}`}
                        description="Runs already started keep the paths they were given."
                        submitLabel="Save guest team"
                        pendingLabel="Saving…"
                        successMessage="Guest team saved"
                        action={updateWorkspaceGuest.bind(null, ws.id, g.teamId)}
                      >
                        <GuestFields level={g.level} paths={g.paths} idPrefix={`guest-${g.teamId}`} />
                      </FormDialog>
                      {blocked ? (
                        <Unavailable reason={blocked} className="btn" inline>
                          Remove
                        </Unavailable>
                      ) : (
                        <RemoveGuestButton team={g.teamName ?? "the team"} remove={removeWorkspaceGuest.bind(null, ws.id, g.teamId)} restore={addWorkspaceGuest.bind(null, ws.id)} guest={{ teamId: g.teamId, level: g.level, paths: g.paths.join("\n") }} />
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {suggestions.length > 0 && (
        <div className="stack" style={{ gap: 8, marginBottom: 12 }}>
          <h3 className="field" id="ws-guest-suggestions">
            Suggested from CODEOWNERS
          </h3>
          <ul className="stack" aria-labelledby="ws-guest-suggestions" style={{ gap: 8, listStyle: "none", padding: 0, margin: 0 }}>
            {suggestions.map((s) => (
              <li key={s.teamId} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <span>
                  {s.teamName} <span className="muted">({s.owner})</span>
                  {s.paths.length > 0 && (
                    <>
                      {" owns "}
                      <PathList paths={s.paths} />
                    </>
                  )}
                </span>
                <FormDialog
                  trigger={`Add ${s.teamName}`}
                  triggerClassName="btn"
                  title={`Add ${s.teamName} as a guest team`}
                  description="The paths come from CODEOWNERS. Check them before you add the team."
                  submitLabel="Add guest team"
                  pendingLabel="Adding…"
                  successMessage={`${s.teamName} added`}
                  action={addWorkspaceGuest.bind(null, ws.id)}
                >
                  <input type="hidden" name="teamId" value={s.teamId} />
                  <GuestFields level="hand_off" paths={s.paths} idPrefix={`suggest-${s.teamId}`} />
                </FormDialog>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="row">
        <FormDialog
          trigger="Add guest team"
          triggerClassName="btn btn-md"
          triggerDisabled={!blocked && addable.length === 0}
          unavailable={blocked ?? (addable.length === 0 ? "Every team already works here." : null)}
          title={`Add a guest team to ${ws.name}`}
          description={`Its members will see this workspace. ${owner} keeps owning it.`}
          submitLabel="Add guest team"
          pendingLabel="Adding…"
          successMessage="Guest team added"
          action={addWorkspaceGuest.bind(null, ws.id)}
        >
          <label className="field">
            Team
            <select name="teamId" className="select" required defaultValue="" autoFocus>
              <option value="" disabled>
                Choose a team
              </option>
              {addable.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <GuestFields level="view" paths={[]} idPrefix="guest-new" />
        </FormDialog>
      </div>
    </section>
  );
}

function PathList({ paths }: { paths: readonly string[] }) {
  const shown = paths.slice(0, 3);
  return (
    <span title={paths.length > shown.length ? paths.join("\n") : undefined}>
      {shown.map((p, i) => (
        <span key={p}>
          {i > 0 && ", "}
          <code style={{ overflowWrap: "anywhere" }}>
            {p}
          </code>
        </span>
      ))}
      {paths.length > shown.length && <span className="muted"> and {paths.length - shown.length} more</span>}
    </span>
  );
}

/** Access level and paths: the same fields when adding and editing. */
function GuestFields({ level, paths, idPrefix }: { level: GuestLevel; paths: readonly string[]; idPrefix: string }) {
  return (
    <>
      <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
        <legend className="field" style={{ marginBottom: 6 }}>
          Access
        </legend>
        <label className="row" style={{ gap: 6, alignItems: "flex-start" }}>
          <input type="radio" name="level" value="view" defaultChecked={level === "view"} aria-describedby={`${idPrefix}-view-hint`} />
          <span>
            View
            <span id={`${idPrefix}-view-hint`} className="hint" style={{ display: "block" }}>
              See sessions, plans and runs, and comment.
            </span>
          </span>
        </label>
        <label className="row" style={{ gap: 6, alignItems: "flex-start" }}>
          <input type="radio" name="level" value="hand_off" defaultChecked={level === "hand_off"} aria-describedby={`${idPrefix}-handoff-hint`} />
          <span>
            Plan and hand off
            <span id={`${idPrefix}-handoff-hint`} className="hint" style={{ display: "block" }}>
              Also start sessions, write and approve plans, and hand off, as far as each person&rsquo;s role allows. Billed to their team.
            </span>
          </span>
        </label>
      </fieldset>
      <label className="field">
        Paths
        <textarea
          name="paths"
          className="textarea code"
          rows={3}
          defaultValue={paths.join("\n")}
          placeholder="services/payments/**"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={`${idPrefix}-paths-hint`}
        />
        <span id={`${idPrefix}-paths-hint`} className="hint">
          One per line, from the repository root, up to {MAX_PATH_SCOPES}. Their agents can&rsquo;t push changes to other files. Leave empty for the whole repository.
        </span>
      </label>
    </>
  );
}
