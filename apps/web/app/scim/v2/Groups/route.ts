import { scimPage } from "@gustwork/core";
import { createGroup, listGroups, wantsMembers } from "@/lib/scim";
import { scimBody, scimJson, scimRoute } from "@/lib/scim-route";

/** SCIM 2.0 Groups: their names feed the identity provider's group mappings (docs/sign-in.md). */
export const GET = scimRoute(async (ctx, req) => {
  const params = new URL(req.url).searchParams;
  return scimJson(await listGroups(ctx, params.get("filter"), scimPage(params), wantsMembers(params)));
});

export const POST = scimRoute(async (ctx, req) => scimJson(await createGroup(ctx, await scimBody(req)), 201));
