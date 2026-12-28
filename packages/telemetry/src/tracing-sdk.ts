import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { tracingEnabled } from "./tracing";

/**
 * Starts the OpenTelemetry SDK with an OTLP/HTTP exporter, but only when
 * OTEL_EXPORTER_OTLP_ENDPOINT (or ..._TRACES_ENDPOINT) is set. The exporter
 * reads the standard OTEL_* variables (headers, timeout, protocol path).
 * Returns a shutdown function that flushes pending spans.
 */
export function startTracing(serviceName: string, version: string): (() => Promise<void>) | undefined {
  if (!tracingEnabled()) return undefined;
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      "service.name": process.env.OTEL_SERVICE_NAME || serviceName,
      "service.version": version,
      "deployment.environment.name": process.env.NODE_ENV ?? "development",
    }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())],
  });
  provider.register();
  return () => provider.shutdown();
}
