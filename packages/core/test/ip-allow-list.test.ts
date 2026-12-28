import { describe, expect, it } from "vitest";
import { ipAllowListRefusal } from "../src/index";

/** GitHub's answer to an address that isn't on an organization's list, word for word. */
const said = (whose: string) =>
  JSON.stringify({ message: `Although you appear to have the correct authorization credentials, the \`${whose}\` organization has an IP allow list enabled, and your IP address is not permitted to access this resource.` });

describe("GitHub's IP allow list", () => {
  it("says whose list it is and what to add where", () => {
    expect(ipAllowListRefusal(said("acme-corp"))).toBe(
      "GitHub turned Gustwork away: the acme-corp organization has an IP allow list, and Gustwork's address isn't on it. " +
        "On GitHub, one of its owners adds the public IP address Gustwork connects from, under Settings → Authentication security → IP allow list.",
    );
  });

  it("reads what GitHub tells git, which names no organization", () => {
    const git = "remote: The repository owner has an IP allow list enabled, and 203.0.113.7 is not permitted to access this repository.\nfatal: unable to access 'https://github.com/acme/api.git/': The requested URL returned error: 403\n";
    expect(ipAllowListRefusal(git)).toMatch(/^GitHub turned Gustwork away: the organization has an IP allow list/);
  });

  it("reads an error made from it, however it is kept, as the same thing", () => {
    const once = ipAllowListRefusal(said("acme"))!;
    expect(ipAllowListRefusal(once)).toBe(once);
    expect(ipAllowListRefusal(`Couldn't list the App's repositories: ${once}`)).toBe(once);
    const unnamed = ipAllowListRefusal("Your organization has an IP allow list enabled")!;
    expect(unnamed).toContain("the organization has an IP allow list");
    expect(ipAllowListRefusal(unnamed)).toBe(unnamed);
  });

  it("leaves every other refusal alone", () => {
    for (const other of [null, undefined, "", '{"message":"Resource not accessible by integration"}', '{"message":"Resource protected by organization SAML enforcement."}', "GitHub GET /repos/acme/ip-allow-list failed: 404"]) expect(ipAllowListRefusal(other)).toBeUndefined();
  });
});
