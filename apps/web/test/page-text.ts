/**
 * The text a server page sends to the browser, without a browser: `pageText(await SomePage(props))`.
 * It walks the React tree, runs the server components in it and collects strings, every prop
 * (what a client component is sent counts, shown or not) and the children. Use it to check that a
 * page does or doesn't carry something; it says nothing about how the page looks.
 */
const isElement = (n: unknown): n is { type: unknown; props: Record<string, unknown> } => typeof n === "object" && n !== null && "$$typeof" in n && "props" in n;

/** Deep enough for every page; stops a component that renders itself. */
const MAX_DEPTH = 80;

/** Calls a component, without the warning React logs for every client component that is called like this. */
function call(component: (props: unknown) => unknown, props: unknown): unknown {
  const log = console.error;
  console.error = (...args: unknown[]) => void (String(args[0]).includes("Invalid hook call") || log(...args));
  try {
    return component(props);
  } finally {
    console.error = log;
  }
}

export async function pageText(node: unknown, depth = 0, seen = new Set<unknown>()): Promise<string> {
  if (node === null || node === undefined || typeof node === "boolean" || typeof node === "function" || typeof node === "symbol") return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return `${node} `;
  if (depth > MAX_DEPTH) return "";
  if (typeof (node as Promise<unknown>).then === "function") return pageText(await (node as Promise<unknown>), depth + 1, seen);
  if (seen.has(node)) return "";
  seen.add(node);
  const all = async (values: Iterable<unknown>) => {
    let out = "";
    for (const v of values) out += await pageText(v, depth + 1, seen);
    return out;
  };
  if (Array.isArray(node) || node instanceof Set) return all(node);
  if (node instanceof Map) return all([...node.entries()].flat());
  if (node instanceof Date) return `${node.toISOString()} `;
  if (!isElement(node)) return all(Object.values(node as Record<string, unknown>));

  const { children, ...props } = node.props ?? {};
  let out = await all(Object.values(props));
  // memo() and forwardRef() wrap the component.
  const wrapped = node.type as { type?: unknown; render?: unknown } | null;
  const component = typeof wrapped === "object" && wrapped !== null ? (wrapped.type ?? wrapped.render) : node.type;
  if (typeof component === "function") {
    let rendered: unknown;
    try {
      rendered = await call(component as (props: unknown) => unknown, node.props);
    } catch (e) {
      // A redirect or a 404 belongs to the page. Anything else is a client component, which can't run
      // here without React's hooks: what it is sent are its props.
      if (e && typeof e === "object" && "digest" in e) throw e;
    }
    out += await pageText(rendered, depth + 1, seen);
  }
  return out + (await pageText(children, depth + 1, seen));
}
