/*
 * Characters that whoever gets a text may refuse. Postgres can't store NUL. And neither Postgres nor a
 * model provider takes JSON with half of a character that JavaScript keeps as two, which is what is left
 * of an emoji where a text is cut to a length. One of them in what a check printed failed the run
 * (gustwork#454).
 */

/** `text` without NUL characters, and with "�" for half a character. */
export const cleanText = (text: string): string => text.replace(/\0|\p{Surrogate}/gu, (c) => (c === "\0" ? "" : "\ufffd"));

/** The first `max` characters of `text`, for a code host that takes no more. A cut never leaves half of an emoji. */
export const cutText = (text: string, max: number): string => (text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, ""));

/** `value` as JSON, with its texts and keys as `cleanText` leaves them. */
export const cleanJson = (value: unknown): string =>
  // JSON.stringify writes both as an escape. Each escape is matched whole, so a backslash with "u0000" behind it stays that.
  JSON.stringify(value).replace(/\\(?:u(0000|d[89a-f]..)|.)/g, (escape, refused?: string) => (refused === undefined ? escape : refused === "0000" ? "" : "\ufffd"));
