/**
 * When a service account token may expire. Apart from lib/service-scopes.ts because the
 * client form imports it, and that file pulls in @gustwork/core, which the browser bundle cannot load.
 */
export const SERVICE_TOKEN_DAY_OPTIONS = [7, 30, 90, 180, 365] as const;
export const DEFAULT_SERVICE_TOKEN_DAYS = 90;
