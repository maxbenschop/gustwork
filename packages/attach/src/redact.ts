const PLACEHOLDER = "[REDACTED]";

/**
 * Replaces known secret values in a stream of terminal output, including values
 * split across chunks. Only as much as could still turn into a secret is held
 * back, so ordinary typing is echoed at once; call `flush` after a short pause
 * to release a held tail that never completed.
 */
export class StreamRedactor {
  private readonly secrets: string[];
  private held = "";

  constructor(secrets: readonly string[]) {
    this.secrets = [...new Set(secrets.filter((s) => s.length >= 8))].sort((a, b) => b.length - a.length);
  }

  push(chunk: string): string {
    if (!this.secrets.length) return chunk;
    let text = this.held + chunk;
    for (const s of this.secrets) text = text.split(s).join(PLACEHOLDER);
    const keep = this.tail(text);
    this.held = text.slice(text.length - keep);
    return text.slice(0, text.length - keep);
  }

  flush(): string {
    const out = this.held;
    this.held = "";
    return out;
  }

  /** Length of the longest end of `text` that is the start of a secret. */
  private tail(text: string): number {
    let best = 0;
    for (const s of this.secrets) {
      for (let n = Math.min(s.length - 1, text.length); n > best; n--) {
        if (text.endsWith(s.slice(0, n))) {
          best = n;
          break;
        }
      }
    }
    return best;
  }
}
