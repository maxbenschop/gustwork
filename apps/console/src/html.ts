/** Server-rendered HTML for the console. Every interpolated value is escaped; `raw` marks trusted markup. */

const RAW = Symbol("raw");
export interface Raw {
  [RAW]: string;
}
export const raw = (s: string): Raw => ({ [RAW]: s });

export const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

type Value = string | number | boolean | null | undefined | Date | Raw | Value[];

function render(v: Value): string {
  if (v === null || v === undefined || v === false) return "";
  if (Array.isArray(v)) return v.map(render).join("");
  if (v instanceof Date) return escape(v.toISOString().replace("T", " ").slice(0, 16) + " UTC");
  if (typeof v === "object" && RAW in v) return v[RAW];
  return escape(String(v));
}

/** html`<p>${name}</p>`: escapes every value. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => (out += render(v) + strings[i + 1]!));
  return raw(out);
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--muted:#666;--line:#ddd;--warn:#a15c00;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--fg:#eee;--muted:#999;--line:#333;--warn:#f0a030;--bad:#f97066}}
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{display:flex;gap:16px;align-items:center;padding:12px 24px;border-bottom:1px solid var(--line)}
header nav{display:flex;gap:12px;flex:1}
main{padding:24px;max-width:1100px}
a{color:inherit}
table{border-collapse:collapse;width:100%;margin:8px 0 24px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted)}
.muted{color:var(--muted)} .warn{color:var(--warn)} .bad{color:var(--bad)}
form.inline{display:inline}
fieldset{border:1px solid var(--line);margin:0 0 16px;padding:12px}
label{display:block;margin:0 0 8px} input,select,textarea{font:inherit}
.banner{padding:8px 12px;border:1px solid var(--warn);margin:0 0 16px}
`;

/** A whole page. `operator` is the signed-in operator, shown with a sign-out button. */
export function page(title: string, body: Raw, opts: { operator?: string; csrf?: string } = {}): string {
  return `<!doctype html>${render(html`<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · Gustwork operator console</title><style>${raw(CSS)}</style></head>
<body><header><strong>Gustwork operator console</strong><nav><a href="/">Organizations</a><a href="/github">GitHub installations</a><a href="/system">Workers and queue</a></nav>
${opts.operator ? html`<span class="muted">${opts.operator}</span><form class="inline" method="post" action="/auth/sign-out"><input type="hidden" name="csrf" value="${opts.csrf ?? ""}"><button>Sign out</button></form>` : ""}</header>
<main><h1>${title}</h1>${body}</main></body></html>`)}`;
}
