import { formatConfigPlan, parseConfig, summarizeConfigPlan } from "@gustwork/core";
import { api, body, json } from "@/lib/api";
import { planConfigFor, secretsFrom } from "@/lib/config";

/**
 * `gustwork config plan`: what applying `config` would create, update and delete. Changes nothing.
 * `plan.errors` lists why the configuration couldn't be applied as written, if anything.
 */
export const POST = api(async (actor, req) => {
  const b = await body<{ config: unknown; secrets: unknown }>(req);
  const plan = await planConfigFor(actor, parseConfig(b.config), secretsFrom(b.secrets));
  return json({ plan, summary: summarizeConfigPlan(plan), text: formatConfigPlan(plan) });
});
