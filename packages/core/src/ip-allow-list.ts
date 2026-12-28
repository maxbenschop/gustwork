/** GitHub's own words, and the sentence made from them below: the same function reads both. */
const REFUSED = /(?:\bthe `?([\w.-]+)`? (organization|enterprise) )?has an IP allow list\b/i;

/**
 * What to tell a person when GitHub turned Gustwork away because of an IP allow list (gustwork#388). `said` is GitHub's
 * answer, or an error message made with this. Undefined for any other text.
 *
 * An organization on GitHub Enterprise Cloud can accept only the addresses on its list. GitHub refuses every other one
 * with a 403, in GraphQL with an error of type FORBIDDEN, although the App is installed and its credentials work:
 * "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list
 * enabled, and your IP address is not permitted to access this resource." Git gets a 403 as well: "The repository owner
 * has an IP allow list enabled, and 203.0.113.7 is not permitted to access this repository."
 * https://docs.github.com/en/enterprise-cloud@latest/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/managing-allowed-ip-addresses-for-your-organization
 */
export function ipAllowListRefusal(said: string | null | undefined): string | undefined {
  const m = REFUSED.exec(said ?? "");
  if (!m) return undefined;
  const whose = m[1] ? `the ${m[1]} ${m[2]!.toLowerCase()}` : "the organization";
  return (
    `GitHub turned Gustwork away: ${whose} has an IP allow list, and Gustwork's address isn't on it. ` +
    `On GitHub, one of its owners adds the public IP address Gustwork connects from, under Settings → Authentication security → IP allow list.`
  );
}
