import { DocsSourceError, MAX_INDEXED_CHARS, type DocBody, type DocsConnector, type DocStub } from "@gustwork/core";
import { DocsHttp, type TokenSource } from "./http";

const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
/** What each indexable type is exported or downloaded as. */
const EXPORTS: Record<string, { export?: string; download?: "text" | "pdf" }> = {
  "application/vnd.google-apps.document": { export: "text/markdown" },
  "application/vnd.google-apps.presentation": { export: "text/plain" },
  "application/pdf": { download: "pdf" },
  "text/markdown": { download: "text" },
  "text/x-markdown": { download: "text" },
  "text/plain": { download: "text" },
};
const MAX_FILES = 20_000;
const MAX_DOWNLOAD_BYTES = 25_000_000;

export interface GoogleDriveOptions {
  tokens: TokenSource;
  /** Folder or shared drive ids. */
  folders: string[];
  connectedAs?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Text of a PDF; defaults to pdf.js through unpdf. */
  pdfText?: (bytes: Uint8Array) => Promise<string>;
  api?: string;
}

type DriveFile = { id: string; name: string; mimeType: string; modifiedTime?: string; webViewLink?: string; size?: string; trashed?: boolean; shortcutDetails?: { targetId: string; targetMimeType: string } };

/**
 * Google Docs, Slides, PDFs and text files in Drive folders or shared drives, and their
 * subfolders, read with the connecting person's read-only token: only what they can open is
 * indexed. Docs are exported as Markdown, Slides as text, and PDFs have their text extracted.
 * A file is re-read when its modified time or folder path changes; trashed, moved-out and
 * unshared files leave the index.
 */
export class GoogleDriveConnector implements DocsConnector {
  private http: DocsHttp;
  private api: string;
  private names: string[] = [];
  private skipped = 0;
  private capped = false;

  constructor(private opts: GoogleDriveOptions) {
    this.http = new DocsHttp({ service: "Google Drive", tokens: opts.tokens, fetch: opts.fetch, sleep: opts.sleep });
    this.api = (opts.api ?? "https://www.googleapis.com/drive/v3").replace(/\/+$/, "");
  }

  get scope(): string {
    const where = this.names.length ? this.names.map((n) => `"${n}"`).join(", ") : `${this.opts.folders.length} folders`;
    const as = this.opts.connectedAs ? `, read as ${this.opts.connectedAs}` : "";
    return [
      `Google Docs, Slides, PDFs and text files in ${where} and their subfolders that the connecting account can open${as}.`,
      this.skipped > 0 && `Skipped ${this.skipped} other ${this.skipped === 1 ? "file" : "files"} (Sheets, images and other types aren't indexed).`,
      this.capped && `Partly indexed: only the first ${MAX_FILES} files.`,
    ]
      .filter(Boolean)
      .join(" ");
  }

  async *list(): AsyncIterable<DocStub> {
    this.names = [];
    this.skipped = 0;
    this.capped = false;
    let count = 0;
    const seen = new Set<string>();
    for (const root of this.opts.folders) {
      const name = await this.folderName(root);
      this.names.push(name);
      const queue: { id: string; path: string }[] = [{ id: root, path: name }];
      seen.add(root);
      while (queue.length) {
        const folder = queue.shift()!;
        for await (const f of this.children(folder.id)) {
          const target = f.mimeType === SHORTCUT && f.shortcutDetails ? { id: f.shortcutDetails.targetId, mimeType: f.shortcutDetails.targetMimeType } : f;
          if (target.mimeType === FOLDER) {
            if (!seen.has(target.id)) {
              seen.add(target.id);
              queue.push({ id: target.id, path: `${folder.path} / ${f.name}` });
            }
            continue;
          }
          if (!EXPORTS[target.mimeType] || f.mimeType === SHORTCUT) {
            // Shortcuts to files are read where they live, if a connected folder holds them.
            if (f.mimeType !== SHORTCUT) this.skipped++;
            continue;
          }
          if (seen.has(f.id)) continue;
          seen.add(f.id);
          if (++count > MAX_FILES) {
            this.capped = true;
            return;
          }
          const title = `${folder.path} / ${f.name}`;
          yield { uri: f.id, title, url: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`, version: `${f.mimeType}:${f.modifiedTime ?? ""}:${title}` };
        }
      }
    }
  }

  async read(page: DocStub): Promise<DocBody | undefined> {
    const mimeType = page.version.slice(0, page.version.indexOf(":"));
    const how = EXPORTS[mimeType];
    if (!how) return undefined;
    const id = encodeURIComponent(page.uri);
    if (how.export) {
      // Exports are capped at 10 MB by Drive: a bigger document fails with exportSizeLimitExceeded.
      const res = await this.http.request(`${this.api}/files/${id}/export?mimeType=${encodeURIComponent(how.export)}`, { missingOk: true }).catch((e: unknown) => {
        if (e instanceof DocsSourceError && /exportSizeLimitExceeded|too large/i.test(e.message)) return null;
        throw e;
      });
      return res ? { content: (await res.text()).slice(0, MAX_INDEXED_CHARS) } : undefined;
    }
    const res = await this.http.request(`${this.api}/files/${id}?alt=media&supportsAllDrives=true`, { missingOk: true });
    if (!res) return undefined;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_DOWNLOAD_BYTES) {
      await res.body?.cancel();
      return undefined;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_DOWNLOAD_BYTES) return undefined;
    if (how.download === "text") return { content: new TextDecoder().decode(bytes).slice(0, MAX_INDEXED_CHARS) };
    try {
      return { content: (await (this.opts.pdfText ?? extractPdfText)(bytes)).slice(0, MAX_INDEXED_CHARS) };
    } catch {
      // A scanned or broken PDF: nothing to index, not a failed sync.
      return undefined;
    }
  }

  private async folderName(id: string): Promise<string> {
    const f = await this.http.json<{ name: string; mimeType: string }>(`${this.api}/files/${encodeURIComponent(id)}?fields=name,mimeType&supportsAllDrives=true`, { missingOk: true });
    if (f) {
      if (f.mimeType !== FOLDER) throw new DocsSourceError("not_found", `"${f.name}" in Google Drive is a file, not a folder. Connect the folder that holds it.`);
      return f.name;
    }
    // A shared drive's id isn't a file id.
    const drive = await this.http.json<{ name: string }>(`${this.api}/drives/${encodeURIComponent(id)}?fields=name`, { missingOk: true });
    if (drive) return drive.name;
    throw new DocsSourceError("not_found", `Google Drive has no folder ${id}, or the account that connected it can't open it.`);
  }

  private async *children(folderId: string): AsyncIterable<DriveFile> {
    let pageToken: string | undefined;
    do {
      const q = new URLSearchParams({
        q: `'${folderId.replace(/['\\]/g, "")}' in parents and trashed = false`,
        fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink,size,shortcutDetails)",
        pageSize: "1000",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        corpora: "allDrives",
      });
      if (pageToken) q.set("pageToken", pageToken);
      const res = await this.http.json<{ files: DriveFile[]; nextPageToken?: string }>(`${this.api}/files?${q}`);
      yield* res.files;
      pageToken = res.nextPageToken;
    } while (pageToken);
  }
}

async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}
