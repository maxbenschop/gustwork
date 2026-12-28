import { denial } from "@/lib/auth";
import { paletteSearch } from "@/lib/search";

/** Title matches for the command palette (Cmd/Ctrl+K). Same access as the search page. */
export async function GET(req: Request) {
  if (await denial("view_workspaces")) return Response.json({ results: [] }, { status: 403 });
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 200);
  if (!q) return Response.json({ results: [] });
  return Response.json({ results: await paletteSearch(q) }, { headers: { "cache-control": "no-store" } });
}
