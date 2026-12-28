import { deleteUser, getUser, patchUser, replaceUser } from "@/lib/scim";
import { scimBody, scimJson, scimRoute } from "@/lib/scim-route";

type P = { id: string };

export const GET = scimRoute<P>(async (ctx, _req, { id }) => scimJson(await getUser(ctx, id)));
export const PUT = scimRoute<P>(async (ctx, req, { id }) => scimJson(await replaceUser(ctx, id, await scimBody(req))));
export const PATCH = scimRoute<P>(async (ctx, req, { id }) => scimJson(await patchUser(ctx, id, await scimBody(req))));
export const DELETE = scimRoute<P>(async (ctx, _req, { id }) => {
  await deleteUser(ctx, id);
  return scimJson(null, 204);
});
