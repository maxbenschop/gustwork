import { api, ApiError, body, json } from "@/lib/api";
import { uploadTestMap, uploadTestMapForService } from "@/lib/test-maps";

/** Larger maps are refused before they are read: split the suite or map less (docs/test-selection.md). */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function sizeCheck(req: Request) {
  const size = Number(req.headers.get("content-length") ?? 0);
  if (size > MAX_UPLOAD_BYTES) throw new ApiError(413, `The map is ${Math.round(size / 1048576)} MB; at most 50 MB can be uploaded.`, "too_large");
}

/** `gustwork tests upload`: a coverage map for test selection, built by the team's CI (a person's token, or a service account's with `test-maps:write`). */
export const POST = api(
  async (actor, req) => {
    sizeCheck(req);
    return json(await uploadTestMap(actor, await body(req)), 201);
  },
  {
    scope: "test-maps:write",
    handler: async (caller, req) => {
      sizeCheck(req);
      return json(await uploadTestMapForService(caller, await body(req)), 201);
    },
  },
);
