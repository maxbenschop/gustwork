/**
 * The Slack app manifest for "Create Slack app from manifest". Scopes are the minimum
 * Gustwork needs: read mentions, reactions and thread replies, post and edit its messages,
 * and look up a person's email to match them to their Gustwork account.
 */
export const SLACK_SCOPES = [
  "app_mentions:read",
  "channels:history",
  "groups:history",
  "reactions:read",
  "chat:write",
  "users:read",
  "users:read.email",
] as const;

export function slackManifest(baseUrl: string, appName = "Gustwork") {
  const url = baseUrl.replace(/\/+$/, "");
  return {
    display_information: { name: appName, description: "Start and follow Gustwork sessions from Slack threads.", background_color: "#14141a" },
    features: { bot_user: { display_name: appName, always_online: true } },
    oauth_config: { scopes: { bot: [...SLACK_SCOPES] } },
    settings: {
      event_subscriptions: { request_url: `${url}/api/slack/events`, bot_events: ["app_mention", "reaction_added", "message.channels", "message.groups"] },
      interactivity: { is_enabled: true, request_url: `${url}/api/slack/interactions` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** Opens api.slack.com with the manifest prefilled. */
export function createAppUrl(baseUrl: string): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(baseUrl)))}`;
}
