import { readAllDocs } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { GoogleDriveConnector, staticToken } from "../src/index";
import { fakeApi, noSleep } from "./fake";

/** A one-page PDF that says `text`, with a correct cross-reference table. */
function tinyPdf(text: string): Uint8Array {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("PDFs in Google Drive", () => {
  it("are indexed by their text", async () => {
    const API = "https://www.googleapis.com/drive/v3";
    const api = fakeApi({
      [`GET ${API}/files/root1?`]: () => ({ name: "Eng", mimeType: "application/vnd.google-apps.folder" }),
      [`GET ${API}/files?`]: ({ url }) => (url.includes("root1") ? { files: [{ id: "pdf", name: "Postmortem.pdf", mimeType: "application/pdf", modifiedTime: "t" }] } : { files: [] }),
      [`GET ${API}/files/pdf?alt=media`]: () => new Response(tinyPdf("Payout retries failed twice")),
    });
    const c = new GoogleDriveConnector({ tokens: staticToken("t"), folders: ["root1"], fetch: api.fetch, sleep: noSleep });
    const [doc] = await readAllDocs(c);
    expect(doc?.content).toContain("Payout retries failed twice");
  });
});
