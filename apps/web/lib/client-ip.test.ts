import { describe, expect, it } from "vitest";
import { clientIpFrom, networkOf, trustedProxies } from "./client-ip";

const headers = (xff?: string) => (name: string) => (name === "x-forwarded-for" ? (xff ?? null) : null);

describe("clientIpFrom", () => {
  it("records nothing when no proxy is trusted, whatever the client sends", () => {
    expect(clientIpFrom(headers("10.9.9.9"), 0)).toBeNull();
    expect(clientIpFrom(headers(), 0)).toBeNull();
  });

  it("ignores a spoofed leftmost entry behind one proxy", () => {
    expect(clientIpFrom(headers("10.9.9.9, 203.0.113.7"), 1)).toBe("203.0.113.7");
    expect(clientIpFrom(headers("203.0.113.7"), 1)).toBe("203.0.113.7");
  });

  it("counts hops from the right behind several proxies", () => {
    expect(clientIpFrom(headers("10.9.9.9, 203.0.113.7, 192.0.2.1"), 2)).toBe("203.0.113.7");
  });

  it("records nothing when the request skipped a proxy", () => {
    expect(clientIpFrom(headers("203.0.113.7"), 2)).toBeNull();
    expect(clientIpFrom(headers(), 1)).toBeNull();
  });
});

describe("trustedProxies", () => {
  it("defaults to none and rejects nonsense", () => {
    expect(trustedProxies(undefined)).toBe(0);
    expect(trustedProxies("")).toBe(0);
    expect(trustedProxies("-1")).toBe(0);
    expect(trustedProxies("1.5")).toBe(0);
    expect(trustedProxies("abc")).toBe(0);
    expect(trustedProxies("2")).toBe(2);
  });
});

describe("networkOf", () => {
  it("is the address itself for IPv4, also when it is written as IPv6", () => {
    expect(networkOf("203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("is the /64 for IPv6, since one client usually holds all of it", () => {
    expect(networkOf("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:0db8:0001:0002::")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(networkOf("::1")).toBe("0:0:0:0::/64");
  });

  it("keeps anything that isn't an address as it is", () => {
    expect(networkOf("unknown")).toBe("unknown");
  });
});
