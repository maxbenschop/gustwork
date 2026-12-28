import { DEVICE_CODE_TTL_MS, createDeviceCode } from "@/lib/device";
import { baseUrl, body, json, publicApi } from "@/lib/api";
import { clientIpFrom, trustedProxies } from "@/lib/client-ip";

/** Step 1 of `gustwork login`: a code the person confirms in the browser. Unauthenticated, so rate limited (lib/device.ts). */
export const POST = publicApi(async (req) => {
  const b = await body<{ client: string }>(req).catch(() => ({}) as { client?: string });
  // Only addresses from trusted proxies (GUSTWORK_TRUSTED_PROXIES); otherwise every caller shares one limit.
  const ip = clientIpFrom((name) => req.headers.get(name), trustedProxies(process.env.GUSTWORK_TRUSTED_PROXIES)) ?? "unknown";
  const { deviceCode, userCode } = await createDeviceCode(typeof b.client === "string" ? b.client : "gustwork CLI", ip);
  const url = `${await baseUrl(req)}/cli/authorize`;
  return json({
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: url,
    verification_uri_complete: `${url}?code=${userCode}`,
    expires_in: DEVICE_CODE_TTL_MS / 1000,
    interval: 2,
  });
});
