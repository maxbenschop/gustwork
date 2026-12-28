import { scimPage } from "@gustwork/core";
import { createUser, listUsers } from "@/lib/scim";
import { scimBody, scimJson, scimRoute } from "@/lib/scim-route";

/** SCIM 2.0 Users (docs/sign-in.md, "SCIM provisioning"). */
export const GET = scimRoute(async (ctx, req) => {
  const params = new URL(req.url).searchParams;
  return scimJson(await listUsers(ctx, params.get("filter"), scimPage(params)));
});

export const POST = scimRoute(async (ctx, req) => scimJson(await createUser(ctx, await scimBody(req)), 201));
