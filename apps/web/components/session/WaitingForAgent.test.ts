import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SHOW_AFTER_MS, WaitingForAgent, waitingText } from "./WaitingForAgent";

describe("WaitingForAgent", () => {
  it("says what it waits for, and its place in the queue when that is known", () => {
    expect(waitingText(2)).toBe("Waiting for a free agent. 2 runs are ahead of this one.");
    expect(waitingText(1)).toBe("Waiting for a free agent. 1 run is ahead of this one.");
    expect(waitingText(0)).toBe("Waiting for a free agent. This run is next.");
    expect(waitingText(null)).toBe("Waiting for a free agent.");
  });

  it("stays out of sight at first, so it doesn't flash when an agent is free", () => {
    const html = (waitedMs: number) => renderToStaticMarkup(createElement(WaitingForAgent, { ahead: 1, waitedMs }));
    expect(html(SHOW_AFTER_MS - 1)).not.toContain("Waiting");
    expect(html(SHOW_AFTER_MS)).toContain("Waiting for a free agent. 1 run is ahead of this one.");
  });
});
