/** A small client for the Gustwork API (/api/v1, /api/cli). */

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly code = "error",
  ) {
    super(message);
  }
}

export const NOT_LOGGED_IN = "Not logged in. Run gustwork login.";

export class Api {
  constructor(
    readonly url: string,
    private readonly token: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, opts: { auth?: boolean } = {}): Promise<T> {
    if (opts.auth !== false && !this.token) throw new CliError(NOT_LOGGED_IN, 1, "unauthorized");
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url.replace(/\/+$/, "")}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(opts.auth !== false && this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new CliError(`Couldn't reach Gustwork at ${this.url}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!res.ok) {
      if (res.status === 401) throw data.error === "token_expired" && data.message ? new CliError(data.message, 1, "unauthorized") : new CliError(NOT_LOGGED_IN, 1, "unauthorized");
      throw new CliError(data.message || `Gustwork answered ${res.status}.`, 1, data.error ?? "error");
    }
    return data as T;
  }

  get<T>(path: string) {
    return this.request<T>("GET", path);
  }

  post<T>(path: string, body: unknown, opts?: { auth?: boolean }) {
    return this.request<T>("POST", path, body, opts);
  }

  put<T>(path: string, body: unknown) {
    return this.request<T>("PUT", path, body);
  }
}

export interface RunJson {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "needs_human" | "cancelled";
  statusLabel: string;
  blueprint: string;
  blueprintLabel: string;
  workspace: { id: string; name: string } | null;
  session: { id: string; title: string } | null;
  branch: string | null;
  prUrl: string | null;
  error: string | null;
  url: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface RunDetail {
  run: RunJson;
  events: { id: number; event: Record<string, unknown>; createdAt: string }[];
  question: { id: string; text: string; answered: boolean } | null;
  continuedBy: string | null;
}
