import { readFile } from "node:fs/promises";
import type { Deps } from "./http";

export { SecretStoreError, type Deps } from "./http";
export { cloudKeyService, isCloudKmsUrl, KMS_SCHEMES, type KeyService } from "./kms";
export {
  allowedPrefixes,
  formatSecretRef,
  isSecretRef,
  parseSecretRef,
  REF_SCHEMES,
  secretRefProblem,
  secretResolver,
  type RefScheme,
  type ResolverOptions,
  type SecretRef,
  type SecretResolver,
} from "./refs";

/** The real environment, network, files and clock. */
export function systemDeps(env: Record<string, string | undefined> = process.env): Deps {
  return { env, fetch: (...args) => fetch(...args), readFile: (path) => readFile(path, "utf8"), now: () => Date.now() };
}
