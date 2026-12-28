import { SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { includeContent, redactString } from "./redact";

/**
 * Tracing helpers over the OpenTelemetry API. Without a registered SDK (see
 * ./tracing-sdk, started only when OTEL_EXPORTER_OTLP_ENDPOINT is set) every
 * span is a no-op, so instrumented code costs next to nothing.
 */
export const tracer = () => trace.getTracer("gustwork");

export const tracingEnabled = () => !!(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);

/** Runs `fn` in a span that ends when it settles; a thrown error marks the span failed. */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer().startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      failSpan(span, err);
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Marks a span failed. The status message is exported to the trace backend,
 * so it follows the log rules: an error's `logMessage` (what it says is safe,
 * e.g. ModelCallError without the provider's body) is used when present; any
 * other message can quote prompts or command output and is exported only with
 * GUSTWORK_LOG_CONTENT=1.
 */
export function failSpan(span: Span, err: unknown) {
  const safe = (err as { logMessage?: unknown } | null)?.logMessage;
  const raw = typeof safe === "string" ? safe : includeContent() ? (err instanceof Error ? err.message : String(err)) : undefined;
  span.setStatus({ code: SpanStatusCode.ERROR, ...(raw ? { message: redactString(raw).slice(0, 500) } : {}) });
  span.setAttribute("error.type", err instanceof Error ? err.name : "Error");
}
