import { CONFIG_SECTIONS, compactConfigItem, configToYaml, formatConfigPlan, isConfigSection, parseConfig, summarizeConfigPlan, type Config, type ConfigItem, type ConfigSection } from "@gustwork/core";
import { revalidatePath } from "next/cache";
import { api, ApiError, body, json } from "@/lib/api";
import { audit } from "@/lib/audit";
import { applyConfigFor, exportConfig, exportConfigForService, exportDefaultConfig, exportDefaultConfigForService, secretsFrom, type DefaultExport } from "@/lib/config";
import { auditService } from "@/lib/service-accounts";

/** The sections `?sections` names, or null when it names none: a plain export. */
function askedSections(req: Request): ConfigSection[] | null {
  const asked = new URL(req.url).searchParams.get("sections");
  if (!asked) return null;
  const sections = asked.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = sections.find((s) => !isConfigSection(s));
  if (unknown) throw new ApiError(400, `There is no section called ${unknown}. The sections are ${CONFIG_SECTIONS.join(", ")}.`, "invalid");
  return sections.filter(isConfigSection);
}

const exported = (config: Config, notes: string[] = []) => {
  const document = Object.fromEntries(Object.entries(config).map(([s, items]) => [s, (items as ConfigItem[]).map((i) => compactConfigItem(s as keyof typeof config, i))]));
  return json({ config: { version: 1, ...document }, yaml: configToYaml(config), notes });
};

/**
 * `gustwork config export`: the organization's configuration as a document (docs/config-as-code.md).
 * `?sections=providers,teams` limits it. Secrets are references, never values. A service account
 * token with `config:read` may export too, unless it is limited to workspaces: the configuration
 * is the whole organization's. Without `?sections`, a section that can't be exported yet (see
 * `exportDefaultConfig`) is left out and `notes` says why.
 */
export const GET = api(
  async (actor, req) => {
    const asked = askedSections(req);
    const { config, sections, notes }: DefaultExport = asked ? { config: await exportConfig(actor, asked), sections: asked, notes: [] } : await exportDefaultConfig(actor);
    await audit(actor, { action: "config.exported", data: { sections } }, undefined, "cli");
    return exported(config, notes);
  },
  {
    scope: "config:read",
    handler: async (caller, req) => {
      if (caller.workspaceIds !== null) throw new ApiError(403, "This token is limited to some workspaces, and the configuration is the whole organization's. Use a token for all workspaces.", "forbidden");
      const asked = askedSections(req);
      const { config, sections, notes }: DefaultExport = asked ? { config: await exportConfigForService(caller.organizationId, asked), sections: asked, notes: [] } : await exportDefaultConfigForService(caller.organizationId);
      await auditService(caller, { action: "config.exported", data: { sections } });
      return exported(config, notes);
    },
  },
);

/**
 * `gustwork config apply`: makes the install match `config` (YAML text or the parsed document).
 * `secrets` holds the values of the secret references it uses. Everything changes in one
 * transaction and is one audit event; a configuration with problems changes nothing (422).
 */
export const PUT = api(async (actor, req) => {
  const b = await body<{ config: unknown; secrets: unknown }>(req);
  const plan = await applyConfigFor(actor, parseConfig(b.config), secretsFrom(b.secrets));
  if (plan.changes.length) revalidatePath("/", "layout");
  return json({ applied: true, plan, summary: summarizeConfigPlan(plan, true), text: formatConfigPlan(plan) });
});
