import Link from "next/link";
import { fallbackGapSentence, fallbackGaps, type TeamAccess } from "@gustwork/core";
import { agentProblem, providerKindLabel } from "@gustwork/core/provider-kinds";
import { isHosted, modelCalls, providers } from "@gustwork/db";
import { formatPrices, unpricedModels } from "@gustwork/gateway/pricing";
import { asc, gte, sum } from "drizzle-orm";
import { Plus } from "lucide-react";
import { addProvider, deleteProvider, setProviderEnabled, updateProvider, updateProviderRouting } from "@/app/actions";
import { ConfirmDialog, FormDialog } from "@/components/Dialog";
import { PageHeader } from "@/components/PageHeader";
import { OwnerField } from "@/components/OwnerField";
import { ownership } from "@/lib/units";
import { db } from "@/lib/db";
import { budgetState, teamAccess } from "@/lib/policy";
import { noPrice } from "@/lib/unpriced";
import { usd } from "@/lib/usage";
import { AccessCell } from "@/components/AccessCell";
import { ActionForm, SubmitButton } from "@/components/forms";
import { Badge } from "@/components/StatusPill";
import { ProviderFields } from "./ProviderFields";

export const metadata = { title: "Models" };

type Provider = typeof providers.$inferSelect;
const FALLBACK_SLOTS = 3;

/** Fallback order and prices for one provider. Its monthly budget is on Settings > Usage. */
function RoutingDialog({ p, all, teams, readOnly }: { p: Provider; all: Provider[]; teams: TeamAccess[]; readOnly: string | null }) {
  // Only models that speak the same API: the agent's client can't switch protocols mid-run.
  const options = all.filter((q) => q.protocol === p.protocol).flatMap((q) => q.models.map((m) => ({ value: `${q.id}::${m}`, label: `${m} (${q.name}${agentProblem(q) ? ", reviews only" : ""})` })));
  const current = p.fallbacks.map((f) => `${f.providerId}::${f.model}`);
  // A fallback follows team Access like the provider itself: a team that may use this provider but not the fallback's skips it.
  const fallbackProviders = [...new Map(p.fallbacks.flatMap((f) => all.filter((q) => q.id === f.providerId && q.id !== p.id)).map((q) => [q.id, q])).values()];
  const gaps = fallbackGaps(teams, p, fallbackProviders);
  const unpriced = unpricedModels(p);
  return (
    <FormDialog
      trigger="Routing"
      triggerClassName="btn btn-ghost"
      unavailable={readOnly}
      title={`Routing for ${p.name}`}
      description="When this provider is down, rate limited or over a blocking monthly budget (Settings > Usage), the model gateway retries, then moves the run's calls to the next fallback and notes it in the run's activity."
      submitLabel="Save routing"
      pendingLabel="Saving…"
      successMessage={`Routing for ${p.name} saved`}
      action={updateProviderRouting.bind(null, p.id)}
    >
      {Array.from({ length: FALLBACK_SLOTS }, (_, i) => (
        <label className="field" key={i}>
          {["First", "Second", "Third"][i]} fallback
          <select name="fallback" defaultValue={current[i] ?? ""} className="select">
            <option value="">None</option>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      ))}
      {gaps.map((g) => (
        <p className="warn-note" role="status" key={g.fallback.id}>
          {fallbackGapSentence(g)} Change the team&apos;s access to let them use it.
        </p>
      ))}
      <label className="field">
        Prices
        <textarea name="prices" className="textarea code" rows={3} defaultValue={formatPrices(p.prices)} placeholder="qwen3-coder: 0.2/0.8" />
        <span className="hint">
          USD per million input/output tokens, one model per line. Two more numbers set what cached input and cache writes cost: 2/10/0.1/2.5. The list prices of Claude, GPT and Gemini models are built in; a price
          here replaces them.
        </span>
      </label>
      {unpriced.length > 0 && <p className="warn-note">{noPrice(unpriced)}, so budgets can&apos;t count what {unpriced.length === 1 ? "it costs" : "they cost"}. Enter 0/0 for a model that costs nothing.</p>}
    </FormDialog>
  );
}

export default async function ModelsPage() {
  const own = await ownership("manage_models");
  const readOnly = own.addDenied;
  const hosted = isHosted();
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [allRows, spendRows, teams, budgets] = await Promise.all([
    db.select().from(providers).orderBy(asc(providers.createdAt)),
    db.select({ providerId: modelCalls.providerId, usd: sum(modelCalls.costUsd) }).from(modelCalls).where(gte(modelCalls.createdAt, monthStart)).groupBy(modelCalls.providerId),
    teamAccess(),
    budgetState(),
  ]);
  // Another business unit's providers are left out.
  const rows = allRows.filter((p) => own.sees(p.unitId));
  const providerBudget = (id: string) => budgets.find((b) => b.scope === "provider" && b.scopeId === id);
  const spend = new Map(spendRows.map((r) => [r.providerId, Number(r.usd ?? 0)]));
  const nameOf = new Map(rows.map((r) => [r.id, r.name]));
  // Said where models are added, because no budget can say it before they are used (gustwork#398).
  const unpriced = [...new Set(rows.filter((p) => p.enabled).flatMap(unpricedModels))];
  const dialog = (
    <FormDialog
      trigger={
        <>
          <Plus size={14} strokeWidth={2.5} /> Add provider
        </>
      }
      title="Add a model provider"
      description="Hosted APIs, cloud platforms (Amazon Bedrock, Google Vertex AI, Azure OpenAI) and self-hosted servers all work. Keys are encrypted and can't be viewed again."
      unavailable={readOnly}
      submitLabel="Add provider"
      pendingLabel="Adding…"
      successMessage="Provider added"
      action={addProvider}
    >
      <OwnerField addTo={own.addTo} noun="provider" />
      <ProviderFields hosted={hosted} />
    </FormDialog>
  );

  return (
    <div className="page">
      <PageHeader
        title="Models"
        description="Teams can use these unless their Access limits it. Budgets are on Usage."
        actions={dialog}
      />
      {rows.map((p) => {
        const unfit = p.enabled ? agentProblem(p) : null;
        return (
          unfit && (
            <div className="banner" data-tone="info" role="note" key={p.id}>
              <div>
                <strong>{p.name} works for reviews only</strong>
                <p>{unfit.message}</p>
              </div>
            </div>
          )
        );
      })}
      {unpriced.length > 0 && (
        <div className="banner" data-tone="warn" role="note">
          <div>
            <strong>{noPrice(unpriced)}</strong>
            <p>
              A budget that only alerts leaves {unpriced.length === 1 ? "it" : "them"} out, and one that stops work refuses {unpriced.length === 1 ? "it" : "them"}, because the cost can&apos;t be counted. Set{" "}
              {unpriced.length === 1 ? "its price" : "their prices"} under Routing, 0/0 for a model that costs nothing.
            </p>
          </div>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="empty">
          <strong>No providers yet</strong>
          <p>
            Add one so agents have a model to run on. The{" "}
            <Link href="/admin/setup#model" className="link">
              setup checklist
            </Link>{" "}
            has presets and a connection test.
          </p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Provider</th>
                <th hidden={own.units.length === 0}>Owner</th>
                <th>API</th>
                <th>Base URL</th>
                <th className="grow">Models</th>
                <th>Fallbacks</th>
                <th className="num">This month</th>
                <th>Access</th>
                <th>Status</th>
                <th hidden={!!readOnly}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="strong">{p.name}</td>
                  <td hidden={own.units.length === 0}>{p.unitId ? own.ownerName(p.unitId) : <span className="muted">Organization</span>}</td>
                  <td>{providerKindLabel(p.kind, p.protocol)}</td>
                  <td>
                    <span className="code cell-clip" style={{ "--clip": "240px" } as React.CSSProperties} title={p.baseUrl}>
                      {p.baseUrl}
                    </span>
                  </td>
                  <td className="grow">
                    <span className="code cell-clip" style={{ "--clip": "280px" } as React.CSSProperties} title={p.models.join(", ")}>
                      {p.models.join(", ")}
                    </span>
                  </td>
                  <td>
                    {p.fallbacks.length ? (
                      <span className="code">{p.fallbacks.map((f) => `${f.model} (${nameOf.get(f.providerId) ?? "removed"})`).join(", then ")}</span>
                    ) : (
                      <span className="dim">None</span>
                    )}
                  </td>
                  <td className="num">
                    {usd(spend.get(p.id) ?? 0)}
                    {providerBudget(p.id) && <span className="faint"> of {usd(providerBudget(p.id)!.amountUsd)}</span>}
                  </td>
                  <td>
                    <AccessCell teams={teams} kind="models" id={p.id} unitId={p.unitId} />
                  </td>
                  <td>{!p.enabled ? <Badge tone="neutral">Disabled</Badge> : agentProblem(p) ? <Badge tone="info">Reviews only</Badge> : <Badge tone="ok">Enabled</Badge>}</td>
                  <td className="row-actions" hidden={!!readOnly}>
                    <div className="row end" style={own.denied(p.unitId) ? { display: "none" } : undefined}>
                      <FormDialog
                        trigger="Edit"
                        triggerClassName="btn btn-ghost"
                        unavailable={readOnly}
                        title={`Edit ${p.name}`}
                        submitLabel="Save provider"
                        pendingLabel="Saving…"
                        successMessage={`${p.name} saved`}
                        action={updateProvider.bind(null, p.id)}
                      >
                        <ProviderFields hosted={hosted} initial={{ id: p.id, name: p.name, protocol: p.protocol, kind: p.kind, settings: p.settings, baseUrl: p.baseUrl, models: p.models, hasKey: !!p.apiKeyEnc }} />
                      </FormDialog>
                      <RoutingDialog p={p} all={rows.filter((q) => q.unitId === p.unitId)} teams={teams} readOnly={readOnly} />
                      <ActionForm action={setProviderEnabled.bind(null, p.id, !p.enabled)}>
                        <SubmitButton className="btn btn-ghost">{p.enabled ? "Disable" : "Enable"}</SubmitButton>
                      </ActionForm>
                      <ConfirmDialog
                        trigger="Remove"
                        triggerClassName="btn btn-ghost btn-danger-quiet"
                        title={`Remove ${p.name}?`}
                        consequences={
                          <>
                            <p>
                              {p.name}, its stored API key, its prices, its monthly budget and its {p.models.length === 1 ? "model" : `${p.models.length} models`} are deleted. People can no longer pick{" "}
                              {p.models.length === 1 ? "it" : "them"} for new work.
                            </p>
                            <p>Past runs keep their history. This can&rsquo;t be undone; to pause the provider instead, disable it.</p>
                          </>
                        }
                        confirmLabel="Remove provider"
                        pendingLabel="Removing…"
                        successMessage={`${p.name} removed`}
                        action={deleteProvider.bind(null, p.id)}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
