import { metricsAuthorized, PROMETHEUS_CONTENT_TYPE } from "@gustwork/telemetry";
import { metrics } from "@/lib/telemetry";

/**
 * Prometheus metrics. The web port is public, so this needs
 * `Authorization: Bearer $GUSTWORK_METRICS_TOKEN`; without that variable the
 * endpoint answers 404, as if it did not exist.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!process.env.GUSTWORK_METRICS_TOKEN) return new Response("Not found", { status: 404 });
  if (!metricsAuthorized(req.headers.get("authorization"))) {
    return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="metrics"' } });
  }
  return new Response(await metrics.registry.render(), { headers: { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" } });
}
