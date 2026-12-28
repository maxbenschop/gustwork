import { describe, expect, it } from "vitest";
import { encodeData, encodeFrame, Frame, frameDecoder, MAX_FRAME } from "../src/frames";
import { allocateIp, bootArgs, macFor, parseSubnet } from "../src/net";

describe("frames", () => {
  it("round-trips frames however the bytes are split", () => {
    const sent = Buffer.concat([encodeFrame(Frame.START, JSON.stringify({ argv: ["sh"] })), encodeFrame(Frame.STDIN, "héllo ✓"), encodeFrame(Frame.STDIN_END), encodeFrame(Frame.EXIT, "7")]);
    for (const step of [1, 2, 3, 7, sent.length]) {
      const got: [number, string][] = [];
      const feed = frameDecoder((type, payload) => got.push([type, payload.toString()]));
      for (let i = 0; i < sent.length; i += step) feed(sent.subarray(i, i + step));
      expect(got).toEqual([[Frame.START, '{"argv":["sh"]}'], [Frame.STDIN, "héllo ✓"], [Frame.STDIN_END, ""], [Frame.EXIT, "7"]]);
    }
  });

  it("splits large data over frames and refuses oversized ones", () => {
    const frames = encodeData(Frame.STDIN, "x".repeat(2_500_000));
    expect(frames.length).toBe(3);
    let total = 0;
    const feed = frameDecoder((_type, payload) => (total += payload.length));
    for (const f of frames) feed(f);
    expect(total).toBe(2_500_000);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(MAX_FRAME + 1, 1);
    expect(() => frameDecoder(() => {})(head)).toThrow(/too large/);
  });
});

describe("network", () => {
  const subnet = parseSubnet("172.30.0.0/16");

  it("gives the host the first address and guests the rest", () => {
    expect(subnet).toMatchObject({ cidr: "172.30.0.0/16", host: "172.30.0.1", netmask: "255.255.0.0", prefix: 16 });
    expect(allocateIp(subnet, [])).toBe("172.30.0.2");
    expect(allocateIp(subnet, ["172.30.0.2", "172.30.0.3", "172.30.0.5"])).toBe("172.30.0.4");
    const small = parseSubnet("10.9.8.9/29");
    expect(small).toMatchObject({ cidr: "10.9.8.8/29", host: "10.9.8.9", netmask: "255.255.255.248" });
    const all = Array.from({ length: 5 }, (_, i) => `10.9.8.${10 + i}`);
    expect(allocateIp(small, all.slice(0, 4))).toBe("10.9.8.14");
    expect(() => allocateIp(small, all)).toThrow(/no free address/);
    expect(() => parseSubnet("not-a-subnet")).toThrow(/not a usable subnet/);
  });

  it("derives a MAC from the address", () => {
    expect(macFor("172.30.1.20")).toBe("06:00:ac:1e:01:14");
  });

  it("boots without a route or name servers unless egress is open", () => {
    expect(bootArgs({ ip: "172.30.0.2", netmask: "255.255.0.0", agentPort: 7070 })).toBe(
      "console=ttyS0 reboot=k panic=1 pci=off quiet ip=172.30.0.2:::255.255.0.0::eth0:off init=/gustwork/init gustwork.port=7070",
    );
    const open = bootArgs({ ip: "172.30.0.2", netmask: "255.255.0.0", gateway: "172.30.0.1", agentPort: 7070, dns: ["1.1.1.1", "8.8.8.8"] });
    expect(open).toContain("ip=172.30.0.2::172.30.0.1:255.255.0.0::eth0:off");
    expect(open).toContain("gustwork.dns=1.1.1.1,8.8.8.8");
  });
});
