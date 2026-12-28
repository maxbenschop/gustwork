import { createHash } from "node:crypto";
import type { SandboxCapabilities } from "@gustwork/core";
import { environmentFiles, environments, isHosted, readStoredSecret, sandboxWorkers } from "@gustwork/db";
import { DEFAULT_ALLOWED_HOSTS, formatRule, parseAllowEntry } from "@gustwork/egress/allowlist";
import { presetForHost } from "@gustwork/egress/presets";
import { asc, gt } from "drizzle-orm";
import { Plus } from "lucide-react";
import { addEnvironment, deleteEnvironment, setDefaultEnvironment, setEnvironmentFiles, setEnvironmentHosts, setEnvironmentRate, setEnvironmentWarmPool, updateEnvironment } from "@/app/actions";
import { AllowedHostsField } from "@/components/AllowedHostsField";
import { AllowHostDialog } from "@/components/AllowHostDialog";
import { ConfigFilesField, type ConfigFile } from "@/components/ConfigFilesField";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { OwnerField } from "@/components/OwnerField";
import { ownership } from "@/lib/units";
import { isUuid } from "@/lib/access";
import { db } from "@/lib/db";
import { teamAccess } from "@/lib/policy";
import { AccessCell } from "@/components/AccessCell";
import { ActionForm, SubmitButton } from "@/components/forms";

export const metadata = { title: "Environments" };

function WarmPoolFields({ poolSize, snapshotIntervalMinutes }: { poolSize: number; snapshotIntervalMinutes: number }) {
  return (
    <>
      <label className="field">
        Warm sandboxes
        <input name="poolSize" type="number" min={0} max={20} step={1} className="input" defaultValue={poolSize} required />
        <span className="hint">Idle sandboxes each worker keeps ready per repository, so runs start in seconds. 0 turns the pool off.</span>
      </label>
      <label className="field">
        Rebuild repo snapshot every (minutes)
        <input name="snapshotIntervalMinutes" type="number" min={0} max={1440} step={1} className="input" defaultValue={snapshotIntervalMinutes} required />
        <span className="hint">
          A snapshot has the repository cloned and <code>.gustwork/setup.sh</code> run, so a run only fetches new commits. It is also rebuilt a few minutes after a
          push to the base branch. 0 turns snapshots off.
        </span>
      </label>
    </>
  );
}

function RateField({ value }: { value: number | null }) {
  return (
    <label className="field">
      Cost per sandbox hour (USD)
      <input name="hourlyRateUsd" type="number" min={0} max={1000} step="any" className="input" defaultValue={value ?? ""} placeholder="0.40" />
      <span className="hint">
        What an hour of a sandbox costs on your infrastructure, shown on runs and in Settings &gt; Usage. Leave empty to use GUSTWORK_SANDBOX_HOURLY_RATE_USD, or no
        price. Runs keep the rate they started with.
      </span>
    </label>
  );
}

const rateSummary = (rate: number | null) => (rate === null ? "Default" : `$${rate}/hour`);

/** [headline, detail]: "2 per repo" over "Snapshot every 30 min". */
const warmSummary = (e: { poolSize: number; snapshotIntervalMinutes: number }): [string, string | null] =>
  e.poolSize === 0 ? ["Off", null] : [`${e.poolSize} per repo`, e.snapshotIntervalMinutes === 0 ? "No snapshots" : `Snapshot every ${e.snapshotIntervalMinutes} min`];

const ISOLATION: Record<SandboxCapabilities["isolation"], { label: string; tone: "ok" | "info" | "neutral" }> = {
  container: { label: "Container", tone: "neutral" },
  "sandboxed-container": { label: "Sandboxed container", tone: "info" },
  vm: { label: "Virtual machine", tone: "ok" },
};
const PROVIDER_NAMES: Record<string, string> = { docker: "Docker", kubernetes: "Kubernetes", firecracker: "Firecracker" };
/** Workers report every 30 seconds; one that has been quiet this long has stopped. */
const WORKER_QUIET_MS = 2 * 60_000;

/** What runs sandboxes right now, as the workers report it: one row per distinct setup. */
async function SandboxProviders() {
  const workers = await db.select().from(sandboxWorkers).where(gt(sandboxWorkers.seenAt, new Date(Date.now() - WORKER_QUIET_MS)));
  const groups = new Map<string, { capabilities: SandboxCapabilities; workers: number; runs: number }>();
  for (const w of workers) {
    const key = JSON.stringify(w.capabilities);
    const g = groups.get(key) ?? { capabilities: w.capabilities, workers: 0, runs: 0 };
    g.workers += 1;
    g.runs += w.concurrency;
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort((a, b) => a.capabilities.provider.localeCompare(b.capabilities.provider));
  if (rows.length === 0) {
    return <p className="muted">No worker is running, so nothing can say what sandboxes run on. Start a worker to see its provider here.</p>;
  }
  return (
    <>
      {rows.map(({ capabilities: c, workers: count, runs }) => (
        <dl className="summary" key={JSON.stringify(c)} aria-label="Sandbox provider">
          <div>
            <dt>Sandbox provider</dt>
            <dd>{PROVIDER_NAMES[c.provider] ?? c.provider}</dd>
          </div>
          <div>
            <dt>Isolation</dt>
            <dd title={c.isolationDetail}>
              <Badge tone={ISOLATION[c.isolation].tone}>{ISOLATION[c.isolation].label}</Badge>
            </dd>
          </div>
          <div>
            <dt>Repo snapshots</dt>
            <dd>{c.snapshots ? "Yes" : "No"}</dd>
          </div>
          <div>
            <dt>Terminal</dt>
            <dd>{c.terminal ? "Yes" : "No"}</dd>
          </div>
          <div>
            <dt>Concurrency</dt>
            <dd>
              {runs} {runs === 1 ? "run" : "runs"} on {count} {count === 1 ? "worker" : "workers"}
              {c.maxSandboxes !== undefined && `, ${c.maxSandboxes} sandboxes each`}
            </dd>
          </div>
          <div>
            <dt>Capacity</dt>
            <dd>{c.capacity}</dd>
          </div>
        </dl>
      ))}
    </>
  );
}

/**
 * "Allow this host" on a run's blocked request links here with `?env=<id>&allow=<host>&run=<id>`:
 * the environment's hosts dialog opens with the host added. Anything malformed is ignored.
 */
function allowRequest(sp: { env?: string; allow?: string; run?: string }) {
  if (!sp.env || !sp.allow) return null;
  const rule = parseAllowEntry(sp.allow);
  if ("error" in rule || rule.wildcard) return null;
  return {
    envId: sp.env,
    host: formatRule(rule),
    suggest: presetForHost(rule.host, rule.port ?? 443)?.id,
    runId: sp.run && isUuid(sp.run) ? sp.run : undefined,
  };
}

export default async function EnvironmentsPage({ searchParams }: { searchParams: Promise<{ env?: string; allow?: string; run?: string }> }) {
  const allow = allowRequest(await searchParams);
  const own = await ownership("manage_environments");
  const readOnly = own.addDenied;
  // Another business unit's environments are left out.
  const rows = (await db.select().from(environments).orderBy(asc(environments.name))).filter((e) => own.sees(e.unitId));
  const editable = new Set(rows.filter((e) => own.denied(e.unitId) === null).map((e) => e.id));
  const teams = await teamAccess();
  // Paths are for everyone who can open this page. Contents may hold registry tokens: they are
  // decrypted, and so sent to the browser, only for people who may edit environments.
  const files = new Map<string, ConfigFile[]>();
  for (const f of await db.select().from(environmentFiles).orderBy(asc(environmentFiles.path))) {
    // A file that can't be decrypted (its key is gone) opens empty, so saving replaces it.
    const content = !editable.has(f.environmentId) ? "" : await readStoredSecret(db, f.organizationId, f.contentEnc).catch(() => "");
    files.set(f.environmentId, [...(files.get(f.environmentId) ?? []), { path: f.path, content }]);
  }
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Add environment
        </>
      }
      title="Add an environment"
      description="An environment is the container image agents work in. Build one per stack with the toolchains, caches and private registries your repositories need."
      unavailable={readOnly}
      submitLabel="Add environment"
      pendingLabel="Adding…"
      successMessage="Environment added"
      action={addEnvironment}
    >
      <OwnerField addTo={own.addTo} noun="environment" />
      <label className="field">
        Name
        <input name="name" className="input code" placeholder="ruby-3-4" required pattern="[a-z0-9][a-z0-9\-]*" />
        <span className="hint">Lowercase letters, numbers and dashes. Shown in the hand-off dialog.</span>
      </label>
      <label className="field">
        Image
        <input name="image" className="input code" placeholder="registry.internal/gustwork/ruby:3.4" required />
        <span className="hint">Must include git and the agent CLIs. Start from docker/sandbox/Dockerfile.</span>
      </label>
      <label className="field">
        Description
        <input name="description" className="input" placeholder="Ruby 3.4, Bundler cache, Postgres client" />
      </label>
      <AllowedHostsField initial={DEFAULT_ALLOWED_HOSTS} />
      <WarmPoolFields poolSize={2} snapshotIntervalMinutes={30} />
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader title="Environments" actions={dialog} />
      <SandboxProviders />
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No environments yet</strong>
          <p>Without one, agents use the default sandbox image from GUSTWORK_SANDBOX_IMAGE and may reach the default package registries.</p>
          {dialog}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th hidden={own.units.length === 0}>Owner</th>
                <th>Image</th>
                <th className="grow">Description</th>
                <th>Allowed hosts</th>
                <th>Config files</th>
                <th>Access</th>
                <th>Warm pool</th>
                <th>Sandbox cost</th>
                <th hidden={!!readOnly}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id}>
                  <td>
                    <span className="row">
                      <span className="code strong">{e.name}</span>
                      {e.isDefault && <Badge tone="info">Default</Badge>}
                    </span>
                  </td>
                  <td hidden={own.units.length === 0}>{e.unitId ? own.ownerName(e.unitId) : <span className="muted">Organization</span>}</td>
                  <td>
                    <span className="code cell-clip" style={{ "--clip": "200px" } as React.CSSProperties} title={e.image}>
                      {e.image}
                    </span>
                  </td>
                  <td className="muted wrap grow">
                    {e.description ? (
                      e.description
                    ) : (
                      <span className="dim">None</span>
                    )}
                  </td>
                  <td className="muted">
                    {e.allowedHosts === null ? (
                      "Default registries"
                    ) : e.allowedHosts.length === 0 ? (
                      "None"
                    ) : (
                      <span className="code cell-clip" style={{ "--clip": "240px" } as React.CSSProperties} title={e.allowedHosts.join(", ")}>
                        {e.allowedHosts.join(", ")}
                      </span>
                    )}
                  </td>
                  <td className="muted">
                    {files.has(e.id) ? (
                      <span className="code cell-clip" style={{ "--clip": "200px" } as React.CSSProperties} title={files.get(e.id)!.map((f) => f.path).join(", ")}>
                        {files.get(e.id)!.map((f) => f.path).join(", ")}
                      </span>
                    ) : (
                      "None"
                    )}
                  </td>
                  <td>
                    <AccessCell teams={teams} kind="environments" id={e.id} unitId={e.unitId} />
                  </td>
                  <td className="muted wrap warm">
                    {warmSummary(e)[0]}
                    {warmSummary(e)[1] && <div className="faint">{warmSummary(e)[1]}</div>}
                  </td>
                  <td className="muted">{rateSummary(e.hourlyRateUsd)}</td>
                  <td className="row-actions env-actions" hidden={!!readOnly}>
                    <div className="row end" style={own.denied(e.unitId) ? { display: "none" } : undefined}>
                      <FormDialog
                        trigger="Edit"
                        triggerClassName="btn btn-ghost"
                        unavailable={readOnly}
                        title={`Edit ${e.name}`}
                        description="The name can't be changed. Changes apply to runs that start after you save."
                        submitLabel="Save environment"
                        pendingLabel="Saving…"
                        successMessage={`${e.name} saved`}
                        action={updateEnvironment.bind(null, e.id)}
                      >
                        <label className="field">
                          Image
                          <input name="image" className="input code" defaultValue={e.image} placeholder="registry.internal/gustwork/ruby:3.4" required spellCheck={false} autoComplete="off" />
                          <span className="hint">Must include git and the agent CLIs. Start from docker/sandbox/Dockerfile.</span>
                        </label>
                        <label className="field">
                          Description
                          <input name="description" className="input" defaultValue={e.description} placeholder="Ruby 3.4, Bundler cache, Postgres client" />
                        </label>
                      </FormDialog>
                      {allow?.envId === e.id && editable.has(e.id) ? (
                        <AllowHostDialog
                          envName={e.name}
                          initial={e.allowedHosts ?? DEFAULT_ALLOWED_HOSTS}
                          host={allow.host}
                          suggest={allow.suggest}
                          runId={allow.runId}
                          action={setEnvironmentHosts.bind(null, e.id)}
                        />
                      ) : (
                      <FormDialog
                        trigger="Allowed hosts"
                        triggerClassName="btn btn-ghost"
                        title={`Allowed hosts for ${e.name}`}
                        description="Sandboxes have no internet access except to these hosts, the model gateway and the git host."
                        submitLabel="Save hosts"
                        pendingLabel="Saving…"
                        successMessage={`Allowed hosts for ${e.name} saved`}
                        action={setEnvironmentHosts.bind(null, e.id)}
                      >
                        <AllowedHostsField initial={e.allowedHosts ?? DEFAULT_ALLOWED_HOSTS} />
                      </FormDialog>
                      )}
                      <FormDialog
                        trigger="Config files"
                        triggerClassName="btn btn-ghost"
                        title={`Config files for ${e.name}`}
                        description="Point package managers at your internal mirrors, for example with ~/.npmrc or ~/.config/pip/pip.conf. Changes apply to runs that start after you save."
                        submitLabel="Save files"
                        pendingLabel="Saving…"
                        successMessage={`Config files for ${e.name} saved`}
                        action={setEnvironmentFiles.bind(null, e.id)}
                      >
                        {/* Keyed by what is stored, so the rows start over from it after a save. */}
                        <ConfigFilesField key={createHash("sha256").update(JSON.stringify(files.get(e.id) ?? [])).digest("hex").slice(0, 16)} initial={files.get(e.id) ?? []} />
                      </FormDialog>
                      <FormDialog
                        trigger="Warm pool"
                        triggerClassName="btn btn-ghost"
                        title={`Warm pool for ${e.name}`}
                        description="Workers keep sandboxes started from a snapshot of each recently used repository, so runs skip the cold start."
                        submitLabel="Save warm pool"
                        pendingLabel="Saving…"
                        action={setEnvironmentWarmPool.bind(null, e.id)}
                      >
                        <WarmPoolFields poolSize={e.poolSize} snapshotIntervalMinutes={e.snapshotIntervalMinutes} />
                      </FormDialog>
                      <FormDialog
                        trigger="Cost"
                        triggerClassName="btn btn-ghost"
                        title={`Sandbox cost for ${e.name}`}
                        description="Sandbox time shows on each run and on the Usage page, next to model spend."
                        submitLabel="Save cost"
                        pendingLabel="Saving…"
                        action={setEnvironmentRate.bind(null, e.id)}
                      >
                        <RateField value={e.hourlyRateUsd} />
                      </FormDialog>
                      {!e.isDefault && !e.unitId && own.denied(null) === null && (
                        <ActionForm action={setDefaultEnvironment.bind(null, e.id)}>
                          <SubmitButton className="btn btn-ghost">Make default</SubmitButton>
                        </ActionForm>
                      )}
                      <ConfirmDialog
                        trigger="Remove"
                        triggerClassName="btn btn-ghost btn-danger-quiet"
                        title={`Remove ${e.name}?`}
                        consequences={
                          <>
                            <p>
                              {e.name} and its settings (allowed hosts, config files, warm pool, sandbox cost) are deleted. People can no longer pick it when they hand off work.
                              {e.isDefault ? " It is currently the default environment." : ""}
                            </p>
                            <p>Past runs keep their history. The container image itself is not touched. This can&rsquo;t be undone.</p>
                          </>
                        }
                        confirmLabel="Remove environment"
                        pendingLabel="Removing…"
                        successMessage={`${e.name} removed`}
                        action={deleteEnvironment.bind(null, e.id)}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {/* Hosted: which machines run sandboxes is the operator console's, not an organization's (HALL-54). */}
      {!isHosted() && <SandboxProviders />}
    </div>
  );
}
