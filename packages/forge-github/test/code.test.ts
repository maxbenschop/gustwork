import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { RepoUnreachable } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { TokenAuth } from "../src/auth";
import { GitHubCodeHost } from "../src/code";
import { readTar } from "@gustwork/core";

/** A ustar header block plus padded content. */
function entry(name: string, content: string | Buffer, type = "0"): Buffer {
  const body = typeof content === "string" ? Buffer.from(content) : content;
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  h.fill(" ", 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/** A pax extended header that sets `path`. */
function pax(path: string): Buffer {
  const rec = (len: number) => `${len} path=${path}\n`;
  let len = rec(0).length;
  while (Buffer.byteLength(rec(len)) !== len) len = Buffer.byteLength(rec(len));
  return entry("PaxHeader", rec(len), "x");
}

const archive = (...parts: Buffer[]) => Buffer.concat([...parts, Buffer.alloc(1024)]);

async function* chunked(b: Buffer, size: number) {
  for (let i = 0; i < b.length; i += size) yield new Uint8Array(b.subarray(i, i + size));
}

async function all(b: Buffer, chunk = 100, maxFileBytes = 1000) {
  const out: { path: string; size: number; text?: string }[] = [];
  for await (const e of readTar(chunked(b, chunk), { maxFileBytes })) out.push({ path: e.path, size: e.size, text: e.bytes && Buffer.from(e.bytes).toString("utf8") });
  return out;
}

describe("readTar", () => {
  it("reads files across chunk boundaries, skips directories, and leaves big files unread", async () => {
    const long = `acme-pay-abc/${"deep/".repeat(30)}file.ts`;
    const tar = archive(
      entry("acme-pay-abc/", "", "5"),
      entry("acme-pay-abc/src/a.ts", "export const a = 1;\n"),
      pax(long),
      entry("acme-pay-abc/ignored-name", "long path ✓"),
      entry("acme-pay-abc/big.bin", Buffer.alloc(5000, 1)),
      entry("acme-pay-abc/b.py", "def b():\n  pass\n"),
    );
    for (const chunk of [1, 7, 512, 4096]) {
      expect(await all(tar, chunk)).toEqual([
        { path: "acme-pay-abc/src/a.ts", size: 20, text: "export const a = 1;\n" },
        { path: long, size: 13, text: "long path ✓" },
        { path: "acme-pay-abc/big.bin", size: 5000, text: undefined },
        { path: "acme-pay-abc/b.py", size: 16, text: "def b():\n  pass\n" },
      ]);
    }
  });
});

describe("GitHubCodeHost", () => {
  const SHA = "a".repeat(40);
  const host = (routes: Record<string, () => Response>) => {
    const seen: string[] = [];
    const fetch = (async (url: string | URL) => {
      const path = String(url).replace("https://api.github.com", "");
      seen.push(path);
      return routes[path]?.() ?? new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    return { host: new GitHubCodeHost({ auth: new TokenAuth("t"), fetch }), seen };
  };

  it("finds the default branch and its head commit", async () => {
    const { host: h } = host({
      "/repos/acme/pay": () => Response.json({ default_branch: "trunk" }),
      "/repos/acme/pay/commits/trunk": () => new Response(SHA),
    });
    expect(await h.head("acme/pay")).toEqual({ defaultBranch: "trunk", commit: SHA });
  });

  it("asks again with the ETag, so an unchanged repository costs no rate limit", async () => {
    const sent: (string | null)[] = [];
    const fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://api.github.com", "");
      const tag = new Headers(init?.headers).get("if-none-match");
      sent.push(tag);
      if (tag) return new Response(null, { status: 304 });
      return path.endsWith("/commits/main") ? new Response(SHA, { headers: { etag: '"c"' } }) : Response.json({ default_branch: "main" }, { headers: { etag: '"r"' } });
    }) as typeof globalThis.fetch;
    const h = new GitHubCodeHost({ auth: new TokenAuth("t"), fetch });
    expect(await h.head("acme/pay")).toEqual({ defaultBranch: "main", commit: SHA });
    expect(await h.head("acme/pay")).toEqual({ defaultBranch: "main", commit: SHA });
    expect(sent).toEqual([null, null, '"r"', '"c"']);
  });

  it("says a repository it can't see is unreachable", async () => {
    const { host: h } = host({});
    await expect(h.head("acme/gone")).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("says when an IP allow list is why it can't read a repository", async () => {
    const message = "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.";
    const { host: h } = host({ "/repos/acme/pay": () => Response.json({ message }, { status: 403 }) });
    await expect(h.head("acme/pay")).rejects.toThrow(/the acme organization has an IP allow list/);
    await expect(h.head("acme/pay")).rejects.toBeInstanceOf(RepoUnreachable);
  });

  it("reads the tarball and strips GitHub's top folder", async () => {
    const tgz = gzipSync(archive(entry(`acme-pay-${SHA.slice(0, 7)}/README.md`, "# Pay\n"), entry(`acme-pay-${SHA.slice(0, 7)}/src/x.go`, "package x\n")));
    const { host: h } = host({ [`/repos/acme/pay/tarball/${SHA}`]: () => new Response(tgz) });
    const files: { path: string; text: string }[] = [];
    for await (const f of h.files("acme/pay", SHA)) files.push({ path: f.path, text: Buffer.from(f.bytes).toString("utf8") });
    expect(files).toEqual([
      { path: "README.md", text: "# Pay\n" },
      { path: "src/x.go", text: "package x\n" },
    ]);
  });

  it("fails, and not the process with it, when the download is cut off halfway", async () => {
    const tgz = gzipSync(archive(entry("acme-pay-1/a.bin", randomBytes(200_000))));
    const cut = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(tgz.subarray(0, 100_000)), pull: (c) => c.error(new TypeError("terminated")) });
    const { host: h } = host({ [`/repos/acme/pay/tarball/${SHA}`]: () => new Response(cut) });
    const read = async () => {
      for await (const _ of h.files("acme/pay", SHA));
    };
    await expect(read()).rejects.toThrow("terminated");
  });
});
