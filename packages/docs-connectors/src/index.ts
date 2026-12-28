import { typedDocSource, type DocsConnector, type DocsCredentials, type DocSourceConfig, type DocSourceKind } from "@gustwork/core";
import { ConfluenceConnector } from "./confluence";
import { GoogleDriveConnector } from "./gdrive";
import { NotionConnector } from "./notion";
import { OAuthTokens, oauthAppFromEnv, type OAuthApp, type OAuthDocKind } from "./oauth";

export * from "./confluence";
export * from "./gdrive";
export * from "./http";
export * from "./notion";
export * from "./oauth";

export interface OAuthSourceDeps {
  /** The source's decrypted tokens. */
  credentials: DocsCredentials;
  /** Stores renewed tokens (encrypted) on the source. */
  saveCredentials: (c: DocsCredentials) => Promise<void>;
  apps?: Partial<Record<OAuthDocKind, OAuthApp>>;
  fetch?: typeof fetch;
}

/** The connector for a Notion, Confluence or Google Drive source. GitHub folders are built by @gustwork/forge-github. */
export function oauthDocsConnector(source: { kind: DocSourceKind; config: DocSourceConfig }, deps: OAuthSourceDeps): DocsConnector {
  const s = typedDocSource(source);
  if (s.kind === "github") throw new Error("GitHub docs folders are read by @gustwork/forge-github");
  const app = deps.apps?.[s.kind] ?? oauthAppFromEnv(s.kind);
  const tokens = new OAuthTokens(s.kind, app, deps.credentials, deps.saveCredentials, deps.fetch);
  const common = { tokens, connectedAs: s.config.connectedAs, fetch: deps.fetch };
  switch (s.kind) {
    case "notion":
      return new NotionConnector({ ...common, workspaceName: s.config.workspaceName });
    case "confluence":
      return new ConfluenceConnector({ ...common, cloudId: s.config.cloudId, site: s.config.site, spaces: s.config.spaces });
    case "gdrive":
      return new GoogleDriveConnector({ ...common, folders: s.config.folders });
  }
}
