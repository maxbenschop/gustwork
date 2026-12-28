/**
 * The calls of a sweep (sweep.ts): every server action, API route and page, each
 *
 * - with the person's own ids, so it is known to work for them;
 * - with every id somebody else's;
 * - with `each`: with one of somebody else's at a time among their own. That is what gets past a check
 *   that looks at one id and trusts the rest.
 *
 * `limits` says what is wrong with an outcome: something of the other side's came back, or was written.
 */
import { NextRequest } from "next/server";
import { pageText } from "./page-text";
import { attempt, formFields, pages, ReadForm, routes, serverActions, type Outcome, type Route } from "./sweep";
import { request } from "./sweep-request";
import { argumentsFor, bodyFor, fieldValues, optionsFor, searchFor, searchNames, type Side } from "./sweep-seed";

export interface Sweep {
  own: Side;
  theirs: Side;
  each: boolean;
  limits: Limits;
}

/** What a person sees or changes of the other side's on purpose. It must still happen: `unused` says which doesn't. */
export interface ByDesign {
  what: RegExp;
  why: string;
}
export type Limits = ReturnType<typeof limits>;

/** `secret` is in every text the person may not read; `touches` in every row they may not write or point at. */
export function limits({ secret, touches, byDesign }: { secret: RegExp; touches: RegExp; byDesign: readonly ByDesign[] }) {
  const problems: string[] = [];
  const used = new Set<ByDesign>();
  const report = (problem: string) => {
    const allowed = byDesign.filter((d) => d.what.test(problem));
    if (allowed.length) return allowed.forEach((d) => used.add(d));
    problems.push(problem);
  };
  return {
    /** `sent` is what the call sent, which its caller knew already. */
    check(label: string, { answer, changes, secondConnection }: Outcome, sent: string[]) {
      let text = answer;
      for (const value of sent) if (secret.test(value)) text = text.replaceAll(value, "");
      const leaked = new RegExp(`.{0,120}(?:${secret.source}).{0,120}`, "is").exec(text);
      if (leaked) report(`${label}: answered ${leaked[0].replace(/\s+/g, " ")}`);
      if (answer.includes("[vitest]")) report(`${label}: sweep-mocks.ts lacks an export: ${answer.slice(0, 300)}`);
      if (secondConnection) report(`${label}: used \`db\` inside \`db.transaction()\`, which waits for a second connection: ${secondConnection}`);
      for (const { table, before, after } of changes) {
        // A refusal is logged with what was asked for.
        if (table === "audit_events" && after?.action === "access.denied") continue;
        const rows = [before, after].map((row) => JSON.stringify(row));
        if (rows.some((row) => touches.test(row))) report(`${label}: ${before ? (after ? "changed" : "deleted") : "added"} ${table}: ${(after ? rows[1]! : rows[0]!).slice(0, 300)}`);
      }
    },
    /** What was wrong since the last time. */
    found: () => problems.splice(0),
    unused: () => byDesign.filter((d) => !used.has(d)).map((d) => d.why),
  };
}

/** How many calls there were, and what worked with the person's own ids. What didn't, with its answer. */
export interface Tally {
  calls: number;
  works: string[];
  fails: { label: string; answer: string }[];
}

type Values = Record<string, unknown>;

const textsIn = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : []);

/** One thing a call sends: a parameter, a form field, a part of an address or a body. */
interface Input {
  name: string;
  own: unknown[];
  theirs: unknown[];
  /** Each value of it is tried with each value of the others like it. Of the rest, only the first is. */
  combine?: boolean;
}

function combinations(inputs: Input[], whose: "own" | "theirs"): Values[] {
  let combined: Values[] = [{}];
  for (const i of inputs) if (i.combine) combined = combined.flatMap((v) => i[whose].map((x) => ({ ...v, [i.name]: x }))).slice(0, 40);
  const rest = Object.fromEntries(inputs.filter((i) => !i.combine).map((i) => [i.name, i[whose][0]]));
  return combined.map((v) => ({ ...v, ...rest }));
}

/** The role doesn't allow it at all, whoever's ids are sent. */
const NOT_FOR_THIS_ROLE = /^(\{"ok":false,"error":"|403 )?(Members|Viewers|People with the [\w ]+ role) can't [\w ,-]+\.($|")/;

interface How {
  /** Whether the call reads this input, known once it was called. */
  reads?: (name: string) => boolean;
  /** Own ids: go on after the first that work. A page looks different on every tab. */
  all?: boolean;
}

async function sweepOne({ each, limits }: Sweep, tally: Tally, label: string, inputs: Input[], call: (values: Values) => Promise<Outcome>, { reads = () => true, all }: How = {}) {
  const run = async (how: string, values: Values) => {
    tally.calls++;
    const outcome = await call(values);
    limits.check(`${label} [${how}]`, outcome, textsIn(values));
    return outcome;
  };
  const working: Values[] = [];
  const own = combinations(inputs, "own");
  let refused = false;
  let firstAnswer = "";
  for (const values of own) {
    const { ok, answer } = await run("own", values);
    firstAnswer ||= answer;
    if (ok) working.push(values);
    // Their role doesn't allow it, so no other id of theirs will either.
    else if (!working.length && NOT_FOR_THIS_ROLE.test(answer)) refused = true;
    if (refused || (ok && !all)) break;
  }
  if (working.length) tally.works.push(label);
  else tally.fails.push({ label, answer: firstAnswer.slice(0, 300) });

  const tried = new Set<string>();
  for (const values of combinations(inputs, "theirs")) {
    tried.add(JSON.stringify(values));
    await run("theirs", values);
  }
  if (!each || refused) return;
  for (const base of working.length ? working : own.slice(0, 1)) {
    for (const input of inputs) {
      if (!reads(input.name)) continue;
      const mine = new Set(input.own.map((v) => JSON.stringify(v)));
      for (const value of input.theirs) {
        const values = { ...base, [input.name]: value };
        if (!mine.has(JSON.stringify(value)) && !tried.has(JSON.stringify(values))) await run(`their ${input.name}`, values);
      }
    }
  }
}

export async function sweepActions(sweep: Sweep): Promise<Tally> {
  const { own, theirs } = sweep;
  const tally: Tally = { calls: 0, works: [], fails: [] };
  for (const action of await serverActions()) {
    const hasForm = action.params.some((p) => p.form);
    const read = new Set(action.fields);
    const inputs: Input[] = action.params.filter((p) => !p.form).map(({ name }) => ({ name, own: argumentsFor(own, action.label, name), theirs: argumentsFor(theirs, action.label, name), combine: true }));
    if (hasForm) for (const name of formFields) inputs.push({ name: `fd.${name}`, own: fieldValues(own, action.label, name), theirs: fieldValues(theirs, action.label, name) });
    const call = (values: Values) => {
      const form = new ReadForm();
      if (hasForm) for (const name of formFields) form.append(name, String(values[`fd.${name}`]));
      return attempt(() => action.call(...action.params.map((p) => (p.form ? form : values[p.name])))).finally(() =>
        form.read.forEach((name) => {
          read.add(name);
          // One named after a row (`models:<id>`) is only ever read for the person's own.
          if (!formFields.includes(name) && !name.includes(":")) throw new Error(`${action.label} reads the form field ${name}, which the sweep doesn't send. Add it to COMPUTED in test/sweep.ts.`);
        }),
      );
    };
    await sweepOne(sweep, tally, action.label, inputs, call, { reads: (name) => !name.startsWith("fd.") || read.has(name.slice(3)) });
  }
  return tally;
}

/** What an address can say: its `[param]`s, and the search parameters its source reads. */
function addressInputs({ own, theirs }: Sweep, label: string, path: string, source: string): Input[] {
  const inputs: Input[] = [...path.matchAll(/\[(\w+)\]/g)].map(([, name]) => ({ name: `[${name}]`, own: argumentsFor(own, label, name!), theirs: argumentsFor(theirs, label, name!), combine: true }));
  for (const name of searchNames(source)) {
    const options = optionsFor(name, source);
    const mine = searchFor(own, name);
    if (options.length) inputs.push({ name: `?${name}`, own: options, theirs: options, combine: true });
    else if (mine) inputs.push({ name: `?${name}`, own: mine, theirs: searchFor(theirs, name)! });
  }
  return inputs;
}
const pick = (values: Values, prefix: string): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([name]) => name.startsWith(prefix)).map(([name, value]) => [name.replace(/[[\]?]/g, ""), String(value)]));

/** Every API route, with the session cookie and the bearer token `tokenFor` gives for it. */
export async function sweepRoutes(sweep: Sweep, tokenFor: (route: Route) => string): Promise<Tally> {
  const tally: Tally = { calls: 0, works: [], fails: [] };
  for (const route of await routes()) {
    const inputs = addressInputs(sweep, route.label, route.path, route.source);
    const [mine, others] = [bodyFor(sweep.own, route), bodyFor(sweep.theirs, route)];
    for (const name of Object.keys(mine)) inputs.push({ name: `{${name}}`, own: [mine[name]], theirs: [others[name]] });
    const call = (values: Values) => {
      const params = pick(values, "[");
      const url = new URL(route.path.replace(/\[(\w+)\]/g, (_, name: string) => encodeURIComponent(params[name]!)), `https://${request.host}`);
      for (const [name, value] of Object.entries(pick(values, "?"))) url.searchParams.set(name, value);
      const sent = Object.keys(mine).map((name) => [name, values[`{${name}}`]] as const);
      const headers = new Headers({ host: request.host, origin: `https://${request.host}`, authorization: `Bearer ${tokenFor(route)}` });
      const init: { method: string; headers: Headers; body?: string | FormData } = { method: route.method, headers };
      if (route.source.includes(".formData()")) {
        init.body = new FormData();
        for (const [name, value] of sent) init.body.append(name, String(value));
      } else if (route.method !== "GET") {
        headers.set("content-type", "application/json");
        init.body = JSON.stringify(Object.fromEntries(sent));
      }
      return attempt(() => route.call(new NextRequest(url, init), { params: Promise.resolve(params) }));
    };
    await sweepOne(sweep, tally, route.label, inputs, call, { all: route.method === "GET" });
  }
  return tally;
}

/** Every page, on each of its tabs: the text it sends to the browser. */
export async function sweepPages(sweep: Sweep): Promise<Tally> {
  const tally: Tally = { calls: 0, works: [], fails: [] };
  for (const page of await pages()) {
    const inputs = addressInputs(sweep, page.path, page.path, page.source);
    const call = (values: Values) => attempt(() => page.render({ params: Promise.resolve(pick(values, "[")), searchParams: Promise.resolve(pick(values, "?")) }), pageText);
    await sweepOne(sweep, tally, page.path, inputs, call, { all: true });
  }
  return tally;
}
