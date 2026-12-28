/**
 * Bitbucket as a code host (docs/code-hosts.md): Bitbucket Cloud over its REST API 2.0
 * (`BitbucketCloudForge`, kind "bitbucket") and Bitbucket Data Center over its REST API 1.0
 * (`BitbucketDataCenterForge`, kind "bitbucket-dc"). Two adapters with one client each, since
 * the two APIs share almost nothing; what they do share (reading a diff, signing webhooks,
 * the connection) lives here once.
 */
export * from "./archive";
export * from "./client";
export * from "./cloud";
export * from "./connection";
export * from "./datacenter";
export * from "./diff";
export * from "./webhook";
