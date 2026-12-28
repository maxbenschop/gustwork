import { formatWithOptions } from "node:util";
import { trace } from "@opentelemetry/api";
import { redactFields, redactString } from "./redact";

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Fields every line may carry. Anything else is allowed too, and goes through redaction. */
export interface LogFields {
  runId?: string;
  sessionId?: string;
  requestId?: string;
  orgId?: string;
  [k: string]: unknown;
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  service: string;
  /** Default: GUSTWORK_LOG_LEVEL, else "info". */
  level?: Level;
  /** Default: GUSTWORK_LOG_FORMAT, else "json" when NODE_ENV=production and "pretty" otherwise. */
  format?: "json" | "pretty";
  /** Where lines go. Default: stdout, stderr for warn and error. */
  write?: (line: string, level: Level) => void;
}

const levelFromEnv = (): Level => {
  const l = process.env.GUSTWORK_LOG_LEVEL?.toLowerCase();
  return l && l in ORDER ? (l as Level) : "info";
};
const formatFromEnv = (): "json" | "pretty" => {
  const f = process.env.GUSTWORK_LOG_FORMAT;
  if (f === "json" || f === "pretty") return f;
  return process.env.NODE_ENV === "production" ? "json" : "pretty";
};

const defaultWrite = (line: string, level: Level) => (level === "warn" || level === "error" ? process.stderr : process.stdout).write(`${line}\n`);

/**
 * Structured logger: one JSON object per line in production, readable lines in
 * development. Every field and the message go through redaction, so a secret
 * passed by mistake comes out as "[REDACTED]". The active trace and span ids
 * are added, which links log lines to traces in Datadog, Grafana or Honeycomb.
 */
export function createLogger(opts: LoggerOptions, bound: LogFields = {}): Logger {
  const min = ORDER[opts.level ?? levelFromEnv()];
  const format = opts.format ?? formatFromEnv();
  const write = opts.write ?? defaultWrite;

  const log = (level: Level, msg: string, fields: LogFields = {}) => {
    if (ORDER[level] < min) return;
    const span = trace.getActiveSpan()?.spanContext();
    const data = redactFields({ ...bound, ...fields }) as Record<string, unknown>;
    const line = {
      time: new Date().toISOString(),
      level,
      service: opts.service,
      msg: redactString(msg),
      ...data,
      ...(span ? { traceId: span.traceId, spanId: span.spanId } : {}),
    };
    if (format === "json") return write(JSON.stringify(line), level);
    const extra = Object.entries(data)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    write(`${line.time.slice(11, 19)} ${level.toUpperCase().padEnd(5)} [${opts.service}] ${line.msg}${extra ? ` ${extra}` : ""}`, level);
  };

  return {
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
    child: (f) => createLogger(opts, { ...bound, ...f }),
  };
}

/** `{ err }` for a caught value, so error fields look the same everywhere. */
export const errorFields = (err: unknown) => ({ err: err instanceof Error ? err : { message: String(err) } });

/**
 * Sends console.log/info/warn/error through `log`, so code that still prints with console
 * (most of the worker) comes out as JSON lines with redaction. Only for the JSON format: in
 * development the console stays as it is. A leading "[name]" becomes the `component` field.
 */
export function captureConsole(log: Logger, format = formatFromEnv()) {
  if (format !== "json") return;
  const route = (level: Level) => (...args: unknown[]) => {
    let component: string | undefined;
    if (typeof args[0] === "string") {
      const m = /^\[([\w:-]+)\]\s*(.*)$/s.exec(args[0]);
      if (m) {
        component = m[1];
        args = m[2] ? [m[2], ...args.slice(1)] : args.slice(1);
      }
    }
    const errors = args.filter((a): a is Error => a instanceof Error);
    const text = formatWithOptions({ breakLength: Infinity }, ...args.filter((a) => !(a instanceof Error)));
    log[level](text || errors[0]?.message || "", { ...(component ? { component } : {}), ...(errors[0] ? { err: errors[0] } : {}) });
  };
  console.log = route("info");
  console.info = route("info");
  console.warn = route("warn");
  console.error = route("error");
}
