import { safeLabel } from "./redact";

/**
 * A small Prometheus registry: counters, gauges and histograms rendered in the
 * text exposition format (version 0.0.4). No dependency, and every label value
 * passes through `safeLabel`, so a secret can't end up in a time series.
 */

type Labels<L extends string> = Partial<Record<L, string | number | boolean | undefined | null>>;

interface Series {
  labels: Record<string, string>;
}

abstract class Metric<L extends string> {
  readonly series = new Map<string, Series & Record<string, unknown>>();
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly L[],
  ) {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) throw new Error(`bad metric name ${name}`);
  }
  abstract readonly type: "counter" | "gauge" | "histogram";

  protected entry<T extends object>(labels: Labels<L>, init: () => T): Series & T {
    const clean: Record<string, string> = {};
    for (const n of this.labelNames) clean[n] = safeLabel(labels[n]);
    const key = JSON.stringify(clean);
    let s = this.series.get(key) as (Series & T) | undefined;
    if (!s) {
      s = { labels: clean, ...init() };
      this.series.set(key, s as unknown as Series & Record<string, unknown>);
    }
    return s;
  }

  reset() {
    this.series.clear();
  }

  abstract lines(): string[];
}

const fmtLabels = (labels: Record<string, string>, extra?: [string, string]) => {
  const all = Object.entries(labels).filter(([, v]) => v !== "");
  if (extra) all.push(extra);
  if (!all.length) return "";
  return `{${all.map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`).join(",")}}`;
};
const num = (n: number) => (Number.isFinite(n) ? String(n) : n > 0 ? "+Inf" : n < 0 ? "-Inf" : "NaN");

export class Counter<L extends string = never> extends Metric<L> {
  readonly type = "counter";
  inc(labels: Labels<L> = {}, by = 1) {
    if (by < 0) throw new Error("counters only go up");
    this.entry(labels, () => ({ value: 0 })).value += by;
  }
  get(labels: Labels<L> = {}) {
    return this.entry(labels, () => ({ value: 0 })).value;
  }
  lines() {
    return [...this.series.values()].map((s) => `${this.name}${fmtLabels(s.labels)} ${num(s.value as number)}`);
  }
}

export class Gauge<L extends string = never> extends Metric<L> {
  readonly type = "gauge";
  set(labels: Labels<L>, value: number) {
    this.entry(labels, () => ({ value: 0 })).value = value;
  }
  inc(labels: Labels<L> = {}, by = 1) {
    this.entry(labels, () => ({ value: 0 })).value += by;
  }
  dec(labels: Labels<L> = {}, by = 1) {
    this.inc(labels, -by);
  }
  get(labels: Labels<L> = {}) {
    return this.entry(labels, () => ({ value: 0 })).value;
  }
  lines() {
    return [...this.series.values()].map((s) => `${this.name}${fmtLabels(s.labels)} ${num(s.value as number)}`);
  }
}

/** Seconds: from 50 ms to an hour, enough for HTTP calls, model calls and whole runs. */
export const DEFAULT_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600];

export class Histogram<L extends string = never> extends Metric<L> {
  readonly type = "histogram";
  constructor(name: string, help: string, labelNames: readonly L[], readonly buckets: readonly number[] = DEFAULT_BUCKETS) {
    super(name, help, labelNames);
  }
  observe(labels: Labels<L>, value: number) {
    const s = this.entry(labels, () => ({ counts: this.buckets.map(() => 0), sum: 0, count: 0 }));
    this.buckets.forEach((b, i) => {
      if (value <= b) s.counts[i]!++;
    });
    s.sum += value;
    s.count++;
  }
  /** Starts a timer; call the result to record the elapsed seconds. */
  startTimer(labels: Labels<L> = {}) {
    const t = performance.now();
    return (more: Labels<L> = {}) => {
      const seconds = (performance.now() - t) / 1000;
      this.observe({ ...labels, ...more }, seconds);
      return seconds;
    };
  }
  lines() {
    const out: string[] = [];
    for (const s of this.series.values()) {
      const counts = s.counts as number[];
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket${fmtLabels(s.labels, ["le", num(b)])} ${counts[i]}`));
      out.push(`${this.name}_bucket${fmtLabels(s.labels, ["le", "+Inf"])} ${s.count}`);
      out.push(`${this.name}_sum${fmtLabels(s.labels)} ${num(s.sum as number)}`);
      out.push(`${this.name}_count${fmtLabels(s.labels)} ${s.count}`);
    }
    return out;
  }
}

export class Registry {
  private metrics = new Map<string, Metric<string>>();
  private collectors: (() => Promise<void> | void)[] = [];

  private add<M extends Metric<string>>(m: M): M {
    const existing = this.metrics.get(m.name);
    if (existing) {
      if (existing.type !== m.type) throw new Error(`metric ${m.name} registered twice with different types`);
      return existing as M;
    }
    this.metrics.set(m.name, m);
    return m;
  }

  counter<L extends string = never>(name: string, help: string, labels: readonly L[] = []) {
    return this.add(new Counter<L>(name, help, labels));
  }
  gauge<L extends string = never>(name: string, help: string, labels: readonly L[] = []) {
    return this.add(new Gauge<L>(name, help, labels));
  }
  histogram<L extends string = never>(name: string, help: string, labels: readonly L[] = [], buckets?: readonly number[]) {
    return this.add(new Histogram<L>(name, help, labels, buckets));
  }

  /** Runs before every scrape, e.g. to read queue depth from the database. A failing collector is skipped. */
  onCollect(fn: () => Promise<void> | void) {
    this.collectors.push(fn);
  }

  async render(): Promise<string> {
    const failed = this.gauge("gustwork_metrics_collector_errors", "Collectors that failed during this scrape.");
    let errors = 0;
    for (const c of this.collectors) {
      try {
        await c();
      } catch {
        errors++;
      }
    }
    failed.set({}, errors);
    const out: string[] = [];
    for (const m of this.metrics.values()) {
      out.push(`# HELP ${m.name} ${m.help.replace(/\n/g, " ")}`, `# TYPE ${m.name} ${m.type}`, ...m.lines());
    }
    return `${out.join("\n")}\n`;
  }
}

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
