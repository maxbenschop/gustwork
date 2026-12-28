/** A fake HTTP API: routes match "METHOD url-prefix" and return JSON (or a Response). Records every call. */
export function fakeApi(routes: Record<string, (req: { url: string; init: RequestInit; body: unknown }) => unknown>) {
  const calls: { method: string; url: string; auth?: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const headers = (init.headers ?? {}) as Record<string, string>;
    calls.push({ method, url, auth: headers.authorization, headers });
    const key = Object.keys(routes)
      .filter((k) => {
        const [m, prefix] = k.split(" ") as [string, string];
        return m === method && url.startsWith(prefix);
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!key) return new Response(JSON.stringify({ message: `no route for ${method} ${url}` }), { status: 404 });
    let body: unknown = init.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {}
    }
    const out = routes[key]!({ url, init, body });
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

export const noSleep = async () => {};
