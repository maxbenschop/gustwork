import type { Sandbox } from "@gustwork/core";

/** What a valid credential gives access to. */
export interface AttachGrant {
  sandbox: Sandbox;
  /** Where shells start. Undefined: the image's default directory. */
  cwd?: string;
  /** Set for every process the person starts (their git identity, for example). */
  env: Record<string, string>;
  /** Values replaced with [REDACTED] in the browser terminal. */
  secrets: readonly string[];
  /** Aborted when the browser terminal must close although the sandbox lives on (the person handed back). */
  revoked?: AbortSignal;
  /** Called once, when the connection has ended. */
  release(): void;
}

/** Checks a credential. Implemented by the worker against `sandbox_sessions`. */
export type Authorize = (token: string, via: "terminal" | "ssh", client: { ip: string }) => Promise<AttachGrant | undefined>;

/** A login shell: bash where the image has it, sh otherwise. */
export const LOGIN_SHELL = ["sh", "-c", 'exec "$(command -v bash || echo sh)" -l'];
export const shellCommand = (command: string) => ["sh", "-c", 'exec "$(command -v bash || echo sh)" -lc "$1"', "sh", command];
