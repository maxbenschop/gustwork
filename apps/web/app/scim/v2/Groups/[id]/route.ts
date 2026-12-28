import { deleteGroup, getGroup, patchGroup, replaceGroup, wantsMembers } from "@/lib/scim";
import { scimBody, scimJson, scimRoute } from "@/lib/scim-route";

type P = { id: string };

export const GET = scimRoute<P>(async (ctx, req, { id }) => scimJson(await getGroup(ctx, id, wantsMembers(new URL(req.url).searchParams))));
export const PUT = scimRoute<P>(async (ctx, req, { id }) => scimJson(await replaceGroup(ctx, id, await scimBody(req))));
export const PATCH = scimRoute<P>(async (ctx, req, { id }) => {
  await patchGroup(ctx, id, await scimBody(req));
  return scimJson(null, 204);
});
export const DELETE = scimRoute<P>(async (ctx, _req, { id }) => {
  await deleteGroup(ctx, id);
  return scimJson(null, 204);
});
