export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Monitoring (docs/monitoring/README.md): traces when OTEL_EXPORTER_OTLP_ENDPOINT is set (Next.js then
  // traces routes, server actions and renders itself), and JSON log lines in production.
  const { startTracing } = await import("@gustwork/telemetry/tracing-sdk");
  const { captureConsole, createLogger } = await import("@gustwork/telemetry");
  const { version } = await import("./package.json");
  startTracing("gustwork-web", process.env.GUSTWORK_VERSION || version);
  captureConsole(createLogger({ service: "web" }));
  if (!process.env.DATABASE_URL) return;
  const { startWithDatabase } = await import("./lib/startup");
  await startWithDatabase();
}
