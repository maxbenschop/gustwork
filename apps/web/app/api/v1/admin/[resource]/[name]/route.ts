import { compactConfigItem, configKey, configLabel, parseConfigItem, summarizeConfigPlan, type ConfigItem, type ConfigSection } from "@gustwork/core";
import { revalidatePath } from "next/cache";
import { api, ApiError, body, json } from "@/lib/api";
import type { CurrentUser } from "@/lib/auth";
import { adminResource, applyConfigItem, exportConfig, secretsFrom } from "@/lib/config";

type Ctx = { params: Promise<{ resource: string; name: string }> };

/** Objects are addressed by name (a budget by what it covers: `org`, `team:Payments`). */
async function target(ctx: Ctx) {
  const p = await ctx.params;
  let name = p.name;
  try {
    name = decodeURIComponent(p.name);
  } catch {
    // Not percent-encoded: use it as it is.
  }
  return { section: adminResource(p.resource), name };
}

async function one(actor: CurrentUser, section: ConfigSection, name: string) {
  const item = ((await exportConfig(actor, [section]))[section] as ConfigItem[]).find((i) => configKey(section, i) === name);
  if (!item) throw new ApiError(404, `There is no ${configLabel(section)} called ${name}.`, "not_found");
  return compactConfigItem(section, item);
}

export const GET = api(async (actor, _req, ctx: Ctx) => {
  const { section, name } = await target(ctx);
  return json(await one(actor, section, name));
});

/**
 * Creates the object or replaces it with the body: the same fields as in a configuration
 * document, without the name. `secrets` holds the values of the secret references it uses.
 * Sending what is already there changes nothing (`changed: false`).
 */
export const PUT = api(async (actor, req, ctx: Ctx) => {
  const { section, name } = await target(ctx);
  const { secrets, ...fields } = await body<Record<string, unknown>>(req);
  const plan = await applyConfigItem(actor, section, name, parseConfigItem(section, name, fields), secretsFrom(secrets));
  if (plan.changes.length) revalidatePath("/", "layout");
  return json({ changed: plan.changes.length > 0, summary: summarizeConfigPlan(plan, true), item: await one(actor, section, name) }, plan.changes.some((c) => c.action === "create") ? 201 : 200);
});

export const DELETE = api(async (actor, _req, ctx: Ctx) => {
  const { section, name } = await target(ctx);
  await applyConfigItem(actor, section, name, null);
  revalidatePath("/", "layout");
  return json({ deleted: true });
});
