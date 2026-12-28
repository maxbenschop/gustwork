import { createServer, type Server } from "node:http";
import { metricsAuthorized, PROMETHEUS_CONTENT_TYPE, runChecks, type Check, type GustworkMetrics, type Logger } from "@gustwork/telemetry";

/**
 * The worker's HTTP port, for probes and scraping only (nothing else listens
 * on it):
 *
 * - GET /health/live: the process is up and its event loop answers.
 * - GET /health/ready: database reachable, schema current, sandbox provider
 *   reachable, queue started. 503 with the failing check otherwise.
 * - GET /metrics: Prometheus. Needs `Authorization: Bearer $GUSTWORK_METRICS_TOKEN`
 *   when that is set; without it, open, since this port is meant to stay
 *   inside the cluster (not published in docker-compose.yml).
 */
export function startHttp(opts: { port: number; host?: string; checks: Record<string, Check>; metrics: GustworkMetrics; log: Logger }): Promise<Server> {
  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return json(405, { error: "method not allowed" });
      if (path === "/health/live") return json(200, { status: "ok" });
      if (path === "/health/ready") {
        const r = await runChecks(opts.checks);
        for (const [name, c] of Object.entries(r.checks)) opts.metrics.checkUp.set({ check: name }, c.ok ? 1 : 0);
        return json(r.status === "ok" ? 200 : 503, r);
      }
      if (path === "/metrics") {
        if (process.env.GUSTWORK_METRICS_TOKEN && !metricsAuthorized(req.headers.authorization)) return json(401, { error: "unauthorized" });
        res.writeHead(200, { "content-type": PROMETHEUS_CONTENT_TYPE, "cache-control": "no-store" });
        return res.end(await opts.metrics.registry.render());
      }
      json(404, { error: "not found" });
    } catch (err) {
      opts.log.error("http handler failed", { path, err });
      if (!res.headersSent) json(500, { error: "internal error" });
      else res.end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "0.0.0.0", () => resolve(server));
  });
}
