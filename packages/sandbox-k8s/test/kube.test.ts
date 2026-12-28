import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { KubeClient, KubeError, loadKubeConnection, parseKubeconfig, parseStatus } from "../src/kube";

const KUBECONFIG = `
apiVersion: v1
current-context: one
contexts:
  - name: one
    context: { cluster: c1, user: u1, namespace: team-a }
  - name: two
    context: { cluster: c2, user: u2 }
clusters:
  - name: c1
    cluster: { server: "https://one.example:6443/", certificate-authority-data: ${Buffer.from("CA").toString("base64")} }
  - name: c2
    cluster: { server: "https://two.example", insecure-skip-tls-verify: true }
users:
  - name: u1
    user: { client-certificate-data: ${Buffer.from("CERT").toString("base64")}, client-key-data: ${Buffer.from("KEY").toString("base64")} }
  - name: u2
    user: { token: secret-token }
`;

describe("kubeconfig", () => {
  it("reads the current context's cluster and client certificate", async () => {
    const c = parseKubeconfig(KUBECONFIG);
    expect(c).toMatchObject({ server: "https://one.example:6443", namespace: "team-a", insecureSkipTlsVerify: false });
    expect([c.ca?.toString(), c.cert?.toString(), c.key?.toString()]).toEqual(["CA", "CERT", "KEY"]);
    expect(c.token).toBeUndefined();
  });

  it("reads a named context with a token", async () => {
    const c = parseKubeconfig(KUBECONFIG, { context: "two" });
    expect(c).toMatchObject({ server: "https://two.example", insecureSkipTlsVerify: true });
    expect(await c.token!()).toBe("secret-token");
  });

  it("says which context is missing", () => {
    expect(() => parseKubeconfig(KUBECONFIG, { context: "nope" })).toThrow(/no context "nope"/);
  });

  it("explains itself when there are no credentials at all", () => {
    expect(() => loadKubeConnection({ GUSTWORK_K8S_KUBECONFIG: "/no/such/kubeconfig" })).toThrow(/GUSTWORK_K8S_KUBECONFIG/);
  });
});

describe("exec status", () => {
  it("maps the API's status to an exit code", () => {
    expect(parseStatus('{"status":"Success"}')).toBe(0);
    expect(parseStatus('{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"3"}]}}')).toBe(3);
    expect(parseStatus('{"status":"Failure","message":"container not found"}')).toEqual(new Error("exec: container not found"));
  });
});

/** A stand-in API server: JSON over HTTP and the exec WebSocket protocol, as the kubelet speaks it. */
describe("KubeClient", () => {
  let server: Server;
  let client: KubeClient;
  const seen: { method: string; url: string; auth?: string; body: string; type?: string }[] = [];
  const execs: { url: URL; protocol: string; frames: Buffer[] }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body, type: req.headers["content-type"] });
        if (req.url === "/missing") return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: 'pods "x" not found' }));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      });
    });
    const wss = new WebSocketServer({ server, handleProtocols: (protocols) => (protocols.has("v5.channel.k8s.io") ? "v5.channel.k8s.io" : "v4.channel.k8s.io") });
    wss.on("connection", (ws, req) => {
      const url = new URL(req.url!, "http://x");
      const record = { url, protocol: ws.protocol, frames: [] as Buffer[] };
      execs.push(record);
      const command = url.searchParams.getAll("command");
      if (command[0] === "fail") {
        ws.send(Buffer.concat([Buffer.from([3]), Buffer.from(JSON.stringify({ status: "Failure", details: { causes: [{ reason: "ExitCode", message: "7" }] } }))]));
        return ws.close();
      }
      if (command[0] === "drop") return ws.terminate();
      ws.send(Buffer.from([1])); // the empty frames a real server opens with
      ws.on("message", (raw: Buffer) => {
        record.frames.push(raw);
        if (raw[0] === 0) ws.send(Buffer.concat([Buffer.from([1]), raw.subarray(1)]));
        if (raw[0] === 255) {
          ws.send(Buffer.concat([Buffer.from([2]), Buffer.from("bye")]));
          ws.send(Buffer.concat([Buffer.from([3]), Buffer.from('{"status":"Success"}')]));
          ws.close();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    client = new KubeClient({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: async () => "tok", source: "test" });
  });
  afterAll(() => void server.close());

  it("sends JSON with the bearer token and parses the answer", async () => {
    const r = await client.request<{ ok: boolean }>("PATCH", "/api/v1/x", { a: 1 }, { contentType: "application/merge-patch+json" });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(seen.at(-1)).toMatchObject({ method: "PATCH", url: "/api/v1/x", auth: "Bearer tok", body: '{"a":1}', type: "application/merge-patch+json" });
  });

  it("throws the API's message, unless the status is allowed", async () => {
    await expect(client.request("GET", "/missing")).rejects.toThrow(/404 pods "x" not found/);
    await expect(client.request("GET", "/missing")).rejects.toBeInstanceOf(KubeError);
    expect((await client.request("GET", "/missing", undefined, { allow: [404] })).status).toBe(404);
  });

  it("runs a command: stdin in, stdout and stderr out, exit code from the status", async () => {
    let out = "";
    let err = "";
    const exec = client.exec("ns", "pod-1", ["cat", "a b"], { stdin: true, onStdout: (c) => (out += c), onStderr: (c) => (err += c) });
    exec.write("hello ");
    exec.write(Buffer.from("world"));
    exec.end();
    expect(await exec.done).toBe(0);
    expect([out, err]).toEqual(["hello world", "bye"]);
    const { url, protocol, frames } = execs.at(-1)!;
    expect(protocol).toBe("v5.channel.k8s.io");
    expect(url.pathname).toBe("/api/v1/namespaces/ns/pods/pod-1/exec");
    expect(url.searchParams.getAll("command")).toEqual(["cat", "a b"]);
    expect(Object.fromEntries([...url.searchParams].filter(([k]) => k !== "command"))).toEqual({ container: "sandbox", stdout: "true", stderr: "true", stdin: "true", tty: "false" });
    expect(frames.at(-1)).toEqual(Buffer.from([255, 0]));
  });

  it("asks for a terminal without a separate stderr, and sends resizes", async () => {
    const exec = client.exec("ns", "pod-1", ["sh"], { stdin: true, tty: { cols: 80, rows: 24 } });
    exec.resize(100, 30);
    exec.end();
    await exec.done;
    const { url, frames } = execs.at(-1)!;
    expect([url.searchParams.get("tty"), url.searchParams.get("stderr")]).toEqual(["true", "false"]);
    expect(frames[0]).toEqual(Buffer.concat([Buffer.from([4]), Buffer.from('{"Width":100,"Height":30}')]));
  });

  it("reports a non-zero exit code, and rejects when the connection is lost", async () => {
    expect(await client.exec("ns", "p", ["fail"]).done).toBe(7);
    await expect(client.exec("ns", "p", ["drop"]).done).rejects.toThrow(/exec in pod p/);
  });
});
