import { compactConfigItem, type ConfigItem } from "@gustwork/core";
import { api, json } from "@/lib/api";
import { adminResource, exportConfig } from "@/lib/config";

/** Lists one kind of object, e.g. GET /api/v1/admin/providers, written as in a configuration document. */
export const GET = api(async (actor, _req, ctx: { params: Promise<{ resource: string }> }) => {
  const section = adminResource((await ctx.params).resource);
  const items = (await exportConfig(actor, [section]))[section] as ConfigItem[];
  return json(items.map((i) => compactConfigItem(section, i)));
});
