import { describe, expect, it } from "vitest";
import { matchKey, mentionParts, mentionQuery, mentionedPeople, notificationRecipients, reanchor, revisionNotes } from "../src/threads";

const v3 = `# Payouts

Intro text.

## Approach
Add a **payout-method resolver** with a registration interface.
- Migrate all rows in one transaction
- Quotes reuse existing fee utilities

## Risks
Verification of Payee lives in the resolver.`;

describe("matchKey", () => {
  it("ignores whitespace and markdown so a rendered selection matches its source", () => {
    expect(matchKey("Add a payout-method\n resolver")).toBe(matchKey("Add a **payout-method** resolver"));
    expect(matchKey("- Quotes reuse [fee](http://x) utilities")).toBe(matchKey("Quotes reuse fee utilities"));
  });
});

describe("reanchor", () => {
  it("keeps a thread anchored when the passage is still in its section", () => {
    const v4 = v3.replace("Intro text.", "A longer intro.");
    expect(reanchor(v3, v4, "Migrate all rows in one transaction")).toEqual({ status: "anchored", quote: "Migrate all rows in one transaction" });
  });

  it("matches across markdown formatting", () => {
    expect(reanchor(v3, v3, "Add a payout-method resolver").status).toBe("anchored");
  });

  it("marks a passage that moved to another section as moved", () => {
    const v4 = v3.replace("- Migrate all rows in one transaction\n", "").replace("Verification of Payee", "Migrate all rows in one transaction. Verification of Payee");
    expect(reanchor(v3, v4, "Migrate all rows in one transaction")).toMatchObject({ status: "moved", quote: "Migrate all rows in one transaction" });
  });

  it("prefers the same section when a passage appears twice", () => {
    const v4 = v3.replace("Verification of Payee", "Quotes reuse existing fee utilities. Verification of Payee");
    expect(reanchor(v3, v4, "Quotes reuse existing fee utilities").status).toBe("anchored");
  });

  it("moves to a close match in the same section when the passage was rewritten", () => {
    const v4 = v3.replace("Migrate all rows in one transaction", "Migrate all rows in batches of 1000, one transaction each");
    expect(reanchor(v3, v4, "Migrate all rows in one transaction")).toEqual({
      status: "moved",
      quote: "Migrate all rows in batches of 1000, one transaction each",
      note: "The passage was rewritten.",
    });
  });

  it("marks a thread outdated when its passage is gone", () => {
    const v4 = v3.replace(/## Risks[\s\S]*/, "");
    expect(reanchor(v3, v4, "Verification of Payee lives in the resolver")).toEqual({ status: "outdated", quote: "Verification of Payee lives in the resolver" });
  });

  it("keeps a quote that spans a section heading anchored when the text is unchanged", () => {
    const quote = "Quotes reuse existing fee utilities\nRisks\nVerification of Payee";
    expect(reanchor(v3, v3, quote)).toEqual({ status: "anchored", quote });
    expect(reanchor(v3, v3.replace("## Risks", "## Dangers"), quote).status).toBe("outdated");
  });

  it("does not fuzzy-match outside the original section", () => {
    const v4 = v3.replace("- Migrate all rows in one transaction\n", "").replace("Verification of Payee lives in the resolver.", "Migrate all rows using transactions.");
    expect(reanchor(v3, v4, "Migrate all rows in one transaction").status).toBe("outdated");
  });
});

describe("mentions", () => {
  const people = [
    { id: "1", name: "Ana" },
    { id: "2", name: "Ana Ruiz" },
    { id: "3", name: "Lee" },
  ];

  it("finds mentions, longest name first, once each", () => {
    expect(mentionedPeople("@Ana Ruiz and @lee: keep the v1 endpoint? cc @Lee", people).map((p) => p.id)).toEqual(["2", "3"]);
    expect(mentionedPeople("@Ana, thoughts?", people).map((p) => p.id)).toEqual(["1"]);
  });

  it("ignores emails and partial names", () => {
    expect(mentionedPeople("mail ana@x.com or @Leeroy", people)).toEqual([]);
  });

  it("splits a body into text and mentions for rendering", () => {
    expect(mentionParts("hi @Lee!", people)).toEqual([{ text: "hi " }, { text: "@Lee", person: people[2] }, { text: "!" }]);
  });

  it("reads the mention being typed", () => {
    expect(mentionQuery("ping @An", 8)).toEqual({ start: 5, query: "An" });
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("a@b", 3)).toBeNull();
  });
});

describe("notificationRecipients", () => {
  const canSee = new Set(["ana", "ben", "sam"]);

  it("notifies mentioned people and the thread's author, never the writer", () => {
    expect(notificationRecipients({ writer: "ana", mentioned: ["sam", "ana"], threadAuthor: "ben", canSee })).toEqual([
      { userId: "sam", reason: "mentioned" },
      { userId: "ben", reason: "replied" },
    ]);
  });

  it("sends one notification when the thread's author is also mentioned", () => {
    expect(notificationRecipients({ writer: "ana", mentioned: ["ben"], threadAuthor: "ben", canSee })).toEqual([{ userId: "ben", reason: "mentioned" }]);
  });

  it("never notifies someone who can't open the workspace", () => {
    expect(notificationRecipients({ writer: "ana", mentioned: ["outsider"], threadAuthor: "former-member", canSee })).toEqual([]);
  });
});

describe("revisionNotes", () => {
  it("includes every reply, not just the first comment", () => {
    expect(
      revisionNotes([
        { kind: "comment", quote: "one transaction", comments: [{ author: "Ben", body: "This locks the table. Batch it." }, { author: "Ana", body: "Agreed,\nbatches of 1000." }] },
        { kind: "strike", quote: "fee utilities", comments: [{ author: "Ben", body: "" }] },
      ]),
    ).toBe(`- On "one transaction":\n  - Ben: This locks the table. Batch it.\n  - Ana: Agreed, batches of 1000.\n- Remove or rewrite: "fee utilities"`);
  });
});
