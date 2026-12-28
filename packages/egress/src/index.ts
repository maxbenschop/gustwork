export * from "./allowlist";
export * from "./guard";
export * from "./presets";
export * from "./proxy";
export * from "./git";
export { LFS_MEDIA, parseLfsPath, type LfsRoute } from "./lfs";
export * from "./go";
export * from "./mcp";
export { JAVA_PROXY_PORT, prepareSandbox } from "./sandbox";

/**
 * Environment variables that send a sandbox's HTTP(S) traffic through the proxy.
 * `direct` lists hosts reached without it, such as the proxy's own address for the model gateway.
 * Java reads none of them, and Go needs more: see `prepareSandbox`.
 */
export function proxyEnv(url: string, direct: string[] = []): Record<string, string> {
  const noProxy = ["localhost", "127.0.0.1", "::1", ...direct].join(",");
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // Node's built-in fetch ignores the variables above unless asked (Node 24+).
    NODE_USE_ENV_PROXY: "1",
  };
}
