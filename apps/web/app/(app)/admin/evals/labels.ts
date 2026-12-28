import type { Outcome } from "@gustwork/core";

type Tone = "ok" | "bad" | "warn" | "info" | "neutral";

export const EVAL_STATUS: Record<"queued" | "running" | "finished" | "failed", { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "Running", tone: "info" },
  finished: { label: "Finished", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
};

export const OUTCOME_TONE: Record<Outcome, Tone> = {
  caught: "ok",
  clean: "ok",
  missed: "bad",
  noise: "bad",
  needs_label: "warn",
  error: "warn",
  pending: "neutral",
};

export const CASE_TYPE: Record<"incident" | "clean", { label: string; tone: Tone }> = {
  incident: { label: "Caused incident", tone: "bad" },
  clean: { label: "Clean", tone: "neutral" },
};

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
