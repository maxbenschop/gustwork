import { scimList, scimResourceTypes } from "@gustwork/core";
import { scimJson, scimRoute } from "@/lib/scim-route";

export const GET = scimRoute(async (ctx) => {
  const types = scimResourceTypes(ctx.base);
  return scimJson(scimList(types, types.length, 1));
});
