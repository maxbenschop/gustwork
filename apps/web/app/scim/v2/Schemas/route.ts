import { scimList, scimSchemas } from "@gustwork/core";
import { scimJson, scimRoute } from "@/lib/scim-route";

export const GET = scimRoute(async () => {
  const schemas = scimSchemas();
  return scimJson(scimList(schemas, schemas.length, 1));
});
