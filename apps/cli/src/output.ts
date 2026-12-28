/** Terminal output that respects NO_COLOR, keeps spinners off when output isn't a TTY, and fits the terminal. */

export interface Out {
  json: boolean;
  color: boolean;
  tty: boolean;
  width: number;
  write(line: string): void;
  error(line: string): void;
}

export function makeOut(opts: { json: boolean; stream?: NodeJS.WriteStream; errStream?: NodeJS.WriteStream; env?: NodeJS.ProcessEnv }): Out {
  const stream = opts.stream ?? process.stdout;
  const err = opts.errStream ?? process.stderr;
  const env = opts.env ?? process.env;
  const tty = !!stream.isTTY;
  return {
    json: opts.json,
    tty,
    // https://no-color.org: any non-empty NO_COLOR turns color off.
    color: tty && !opts.json && !env.NO_COLOR && env.TERM !== "dumb",
    width: tty ? Math.max(40, stream.columns || 80) : Number.POSITIVE_INFINITY,
    write: (line) => void stream.write(`${line}\n`),
    error: (line) => void err.write(`${line}\n`),
  };
}

const CODES = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39] } as const;
export type Style = keyof typeof CODES;

export const paint = (out: Pick<Out, "color">, style: Style, text: string) => (out.color ? `\u001b[${CODES[style][0]}m${text}\u001b[${CODES[style][1]}m` : text);

/** Cuts a line to the terminal width. Lines are never wrapped mid-word by us; long ones end in "…". */
export function fit(text: string, width: number): string {
  const line = text.replace(/\s*\n\s*/g, " ");
  return line.length > width ? `${line.slice(0, Math.max(0, width - 1))}…` : line;
}

/** A spinner on stderr, only when it is a TTY. Otherwise prints the message once. */
export function spinner(out: Out, message: string, stream: NodeJS.WriteStream = process.stderr) {
  if (!stream.isTTY || out.json) {
    if (!out.json) out.error(message);
    return { stop: () => {} };
  }
  const frames = ["|", "/", "-", "\\"];
  let i = 0;
  const t = setInterval(() => stream.write(`\r${frames[i++ % frames.length]} ${message}`), 120);
  return {
    stop: () => {
      clearInterval(t);
      stream.write("\r\u001b[2K");
    },
  };
}
