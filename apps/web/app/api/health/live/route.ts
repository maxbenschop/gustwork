/** Liveness: the server process is up and answering. Touches nothing else, so a database outage never restarts the pod. */
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok" }, { headers: { "cache-control": "no-store" } });
}
