import { scimServiceProviderConfig } from "@gustwork/core";
import { scimJson, scimRoute } from "@/lib/scim-route";

export const GET = scimRoute(async (ctx) => scimJson(scimServiceProviderConfig(ctx.base)));
