import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { buildConnector } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressProblem, allowedHostsProblem, BlockedAddressError, guardedFetch, resolvePublic, tenantFetch, tenantUrlProblem, type Lookup } from "../src/guard";

const answers: Record<string, string[]> = {
  "public.test": ["93.184.216.34"],
  "internal.test": ["10.0.0.5"],
  "metadata.test": ["169.254.169.254"],
  "mixed.test": ["93.184.216.34", "192.168.1.1"],
  "six.test": ["2606:4700::1111"],
  "local6.test": ["fd00:ec2::254"],
};
const lookup: Lookup = async (host) => {
  if (!answers[host]) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  return answers[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

describe("addressProblem", () => {
  it.each([
    "0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.8.9.10", "169.254.169.254", "169.254.0.1",
    "172.16.0.1", "172.31.255.255", "192.0.0.8", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9",
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
    "::", "::1", "[::1]", "fc00::1", "fd00:ec2::254", "fe80::1", "fe80::1%eth0", "fec0::1", "ff02::1", "2001:db8::1", "64:ff9b::a00:1", "2002:a00:1::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.1.2.3", "0:0:0:0:0:ffff:c0a8:101", "::10.0.0.1",
  ])("refuses %s", (ip) => expect(addressProblem(ip)).toMatch(/private|loopback/));

  it.each(["1.1.1.1", "8.8.8.8", "93.184.216.34", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "169.253.1.1", "198.17.0.1", "223.255.255.254", "2606:4700::1111", "2a00:1450:4001::1", "::ffff:8.8.8.8", "::ffff:808:808"])(
    "allows %s",
    (ip) => expect(addressProblem(ip)).toBeNull(),
  );

  it("refuses what is not an address", () => {
    for (const s of ["", "example.com", "1.2.3", "1.2.3.4.5", "gggg::1"]) expect(addressProblem(s)).toBe("not an IP address");
  });
});

describe("resolvePublic", () => {
  it("returns the checked addresses of a public name or address", async () => {
    expect(await resolvePublic("public.test", { lookup })).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(await resolvePublic("six.test.", { lookup })).toEqual([{ address: "2606:4700::1111", family: 6 }]);
    expect(await resolvePublic("8.8.8.8", { lookup })).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(await resolvePublic("[2606:4700::1111]", { lookup })).toEqual([{ address: "2606:4700::1111", family: 6 }]);
  });

  it("refuses private addresses, and names with any private answer, without saying what they resolved to", async () => {
    for (const host of ["127.0.0.1", "[::1]", "169.254.169.254", "internal.test", "metadata.test", "mixed.test", "local6.test"]) {
      const err = await resolvePublic(host, { lookup }).catch((e: unknown) => e);
      expect(err, host).toBeInstanceOf(BlockedAddressError);
      expect((err as Error).message, host).toContain(host);
      if (host.endsWith(".test")) expect((err as Error).message).not.toMatch(/\d+\.\d+\.\d+\.\d+|fd00/);
    }
  });

  it("passes on a name that does not resolve", async () => {
    await expect(resolvePublic("nowhere.test", { lookup })).rejects.toMatchObject({ code: "ENOTFOUND" });
  });

  it("refuses localhost with the system resolver", async () => {
    await expect(resolvePublic("localhost")).rejects.toBeInstanceOf(BlockedAddressError);
  });
});

/**
 * guardedFetch with its real connector logic (protocol check, resolvePublic, connecting to the
 * checked address) and a stand-in for the TLS dial underneath: every "connection" is a plain TCP
 * one to a local server, so https URLs work without certificates. What the stand-in is asked to
 * dial is what undici's own connector would dial and verify.
 */
describe("guardedFetch", () => {
  let server: Server;
  let port: number;
  let dialled: { hostname: string; servername?: string | null; protocol: string }[];
  let f: typeof fetch;

  beforeEach(async () => {
    server = createServer((req, res) => {
      const to = new URL(req.url ?? "/", "https://x").searchParams.get("to");
      if (to) return void res.writeHead(302, { location: to }).end();
      res.end(`ok ${req.headers.host}${req.url}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
    dialled = [];
    const dial: buildConnector.connector = (o, callback) => {
      dialled.push({ hostname: o.hostname, servername: o.servername, protocol: o.protocol });
      const socket = connect(port, "127.0.0.1", () => callback(null, socket));
      socket.once("error", (err) => callback(err, null));
    };
    f = guardedFetch({ lookup, connect: dial });
  });
  afterEach(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));

  it("requests a public https URL at the address it checked, verifying the name", async () => {
    const res = await f("https://public.test/v1/models");
    expect(await res.text()).toBe("ok public.test/v1/models");
    expect(dialled).toEqual([{ hostname: "93.184.216.34", servername: "public.test", protocol: "https:" }]);
  });

  it.each([
    "http://public.test/",
    "https://127.0.0.1/",
    "https://127.0.0.1:8443/v1",
    "https://[::1]/",
    "https://localhost.localdomain.internal.test/",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::ffff:169.254.169.254]/",
    "https://2130706433/",
    "https://internal.test/",
    "https://metadata.test/",
    "https://mixed.test/",
    "https://local6.test/",
  ])("refuses %s", async (url) => {
    answers["localhost.localdomain.internal.test"] = ["127.0.0.1"];
    await expect(f(url, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(BlockedAddressError);
    expect(dialled).toEqual([]);
  });

  it("checks every redirect: a public server cannot send us to a private address or to http", async () => {
    for (const to of ["https://internal.test/secret", "https://169.254.169.254/latest/meta-data/", "http://public.test/", "https://127.0.0.1/"]) {
      dialled = [];
      const err = await f(`https://public.test/?to=${encodeURIComponent(to)}`).catch((e: unknown) => e);
      expect(err, to).toBeInstanceOf(BlockedAddressError);
      // Nothing but the first, public hop was ever dialled (none at all when its connection was reused).
      expect(dialled.filter((d) => d.hostname !== "93.184.216.34"), to).toEqual([]);
    }
    const ok = await f(`https://public.test/?to=${encodeURIComponent("https://six.test/next")}`);
    expect(await ok.text()).toBe("ok six.test/next");
  });

  it("leaves other failures as they are", async () => {
    const err = await f("https://nowhere.test/").catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(BlockedAddressError);
    expect(err).toBeInstanceOf(Error);
  });
});

describe("tenantFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GUSTWORK_HOSTED;
  });

  it("is the plain fetch on a self-hosted install", async () => {
    const plain = vi.fn(async () => new Response("plain"));
    vi.stubGlobal("fetch", plain);
    expect(await (await tenantFetch("http://localhost:11434/v1/models")).text()).toBe("plain");
    expect(plain).toHaveBeenCalledWith("http://localhost:11434/v1/models", undefined);
  });

  it("is the guarded fetch on hosted", async () => {
    const plain = vi.fn(async () => new Response("plain"));
    vi.stubGlobal("fetch", plain);
    process.env.GUSTWORK_HOSTED = "1";
    for (const url of ["http://localhost:11434/v1/models", "https://localhost/", "https://169.254.169.254/", "https://127.0.0.1/", "https://10.0.0.1/"]) {
      await expect(tenantFetch(url), url).rejects.toBeInstanceOf(BlockedAddressError);
    }
    expect(plain).not.toHaveBeenCalled();
  });
});

describe("save-time checks", () => {
  const env = { GUSTWORK_HOSTED: "1" };

  it("say nothing on a self-hosted install", async () => {
    expect(await tenantUrlProblem("http://localhost:11434/v1", { lookup, env: {} })).toBeNull();
    expect(allowedHostsProblem(["127.0.0.1", "10.0.0.1:8080"], {})).toBeNull();
  });

  it("refuse http, private addresses and names that resolve to them on hosted", async () => {
    expect(await tenantUrlProblem("not a url", { lookup, env })).toMatch(/isn't a web address/);
    expect(await tenantUrlProblem("http://public.test/v1", { lookup, env })).toMatch(/https/);
    for (const url of ["https://127.0.0.1/v1", "https://169.254.169.254/", "https://internal.test/v1", "https://mixed.test/"]) {
      expect(await tenantUrlProblem(url, { lookup, env }), url).toMatch(/can't be used/);
    }
    expect(await tenantUrlProblem("https://public.test/v1", { lookup, env })).toBeNull();
    // Not resolvable yet: the request-time check decides.
    expect(await tenantUrlProblem("https://nowhere.test/v1", { lookup, env })).toBeNull();
  });

  it("refuse private addresses in an allowed-hosts list on hosted", () => {
    expect(allowedHostsProblem(["registry.npmjs.org", "*.example.com", "8.8.8.8:53"], env)).toBeNull();
    expect(allowedHostsProblem(["registry.npmjs.org", "169.254.169.254"], env)).toMatch(/169\.254\.169\.254/);
    expect(allowedHostsProblem(["10.0.0.5:5432"], env)).toMatch(/10\.0\.0\.5:5432/);
    expect(allowedHostsProblem(["[::1]:8080"], env)).toMatch(/::1/);
  });
});
