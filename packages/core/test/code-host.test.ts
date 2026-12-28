import { describe, expect, it } from "vitest";
import { bitbucketKind, changeRef, changeRefIsMerge, changeRefNumber, chooseCodeHost, codeHostLinks, codeHostScopePath, configuredCodeHosts, connectedCodeHosts, defaultHostToRecord, firstStoredHost, mixedHostTerms, storedWorkspaceCodeHost, workspaceCodeHost, codeHostTerms, isRepoPath, parseChangeNumber, repoGitPath, REPO_PATH } from "../src/code-host";

describe("codeHostTerms", () => {
  it("uses each host's own words", () => {
    expect(codeHostTerms("github")).toMatchObject({ change: "pull request", abbr: "PR", sigil: "#" });
    expect(codeHostTerms("gitlab")).toMatchObject({ change: "merge request", abbr: "MR", sigil: "!" });
    expect(codeHostTerms().name).toBe("GitHub");
    expect(codeHostTerms("bitbucket")).toMatchObject({ name: "Bitbucket", change: "pull request", abbr: "PR", sigil: "#" });
    expect(codeHostTerms("bitbucket-dc")).toMatchObject({ name: "Bitbucket", change: "pull request", abbr: "PR", sigil: "#" });
  });
});

describe("changeRef", () => {
  it("names the ref a host keeps a change's head under", () => {
    expect(changeRef("github", 7)).toBe("refs/pull/7/head");
    expect(changeRef(undefined, 7)).toBe("refs/pull/7/head");
    expect(changeRef("gitlab", 7)).toBe("refs/merge-requests/7/head");
    expect(changeRef("bitbucket-dc", 7)).toBe("refs/pull-requests/7/from");
    expect(changeRef("bitbucket", 7)).toBe("refs/pull-requests/7/from");
  });
  it("reads the number back from either host's ref", () => {
    expect(changeRefNumber("refs/pull/12/head")).toBe(12);
    expect(changeRefNumber("refs/merge-requests/12/head")).toBe(12);
    expect(changeRefNumber("refs/pull-requests/12/from")).toBe(12);
    expect(changeRefNumber("refs/pull-requests/12/merge")).toBeUndefined();
    expect(changeRefNumber("refs/heads/main")).toBeUndefined();
  });
});

describe("isRepoPath", () => {
  it("takes owner/name on GitHub and subgroups on GitLab", () => {
    expect(isRepoPath("github", "acme/api")).toBe(true);
    expect(isRepoPath("github", "acme/platform/api")).toBe(false);
    expect(isRepoPath("gitlab", "acme/api")).toBe(true);
    expect(isRepoPath("gitlab", "acme/platform/api")).toBe(true);
    expect(isRepoPath("gitlab", "api")).toBe(false);
  });
  it('takes GitHub names that start with "." or "-", as before GitLab existed', () => {
    for (const ok of ["acme/.github", "acme/-scratch", "acme/.dotfiles.v2", "a-b/c_d.e"]) {
      expect(isRepoPath("github", ok), ok).toBe(true);
      expect(REPO_PATH.test(ok), ok).toBe(true);
    }
    for (const bad of ["acme/.", "acme/..", "../api", "acme/...", "./api"]) {
      expect(isRepoPath("github", bad), bad).toBe(false);
      expect(REPO_PATH.test(bad), bad).toBe(false);
    }
    // GitLab's own rule: a path starts with a letter, a digit or "_".
    expect(isRepoPath("gitlab", "acme/.github")).toBe(false);
    expect(isRepoPath("gitlab", "acme/-scratch")).toBe(false);
  });
  it("never takes a path that climbs or has empty parts", () => {
    for (const bad of ["acme/../api", "acme/./api", "acme//api", "/acme/api", "acme/api/", "acme/a b", "acme/api?x=1", "acme/.../api"]) {
      expect(isRepoPath("gitlab", bad), bad).toBe(false);
      expect(isRepoPath("github", bad), bad).toBe(false);
      expect(REPO_PATH.test(bad), bad).toBe(false);
    }
    expect(isRepoPath("gitlab", Array.from({ length: 22 }, () => "a").join("/"))).toBe(false);
  });
});

describe("Bitbucket repository paths", () => {
  it("takes workspace/repo on Cloud and PROJECT/repo or ~user/repo on Data Center", () => {
    expect(isRepoPath("bitbucket", "acme/payments-api")).toBe(true);
    expect(isRepoPath("bitbucket", "acme/platform/api")).toBe(false);
    expect(isRepoPath("bitbucket", "~jo/api")).toBe(false);
    expect(isRepoPath("bitbucket-dc", "PAY/payments-api")).toBe(true);
    expect(isRepoPath("bitbucket-dc", "~jo.smith/scratch")).toBe(true);
    expect(isRepoPath("bitbucket-dc", "PAY/../api")).toBe(false);
    expect(isRepoPath("bitbucket-dc", "PAY/..")).toBe(false);
    expect(REPO_PATH.test("~jo/scratch")).toBe(true);
    expect(REPO_PATH.test("acme/~jo")).toBe(false);
  });
  it("tells Cloud from Data Center by the address", () => {
    expect(bitbucketKind(undefined)).toBe("bitbucket");
    expect(bitbucketKind("https://bitbucket.org")).toBe("bitbucket");
    expect(bitbucketKind("https://bitbucket.acme.com")).toBe("bitbucket-dc");
    expect(bitbucketKind("https://git.acme.com/bitbucket")).toBe("bitbucket-dc");
  });
});

describe("codeHostLinks", () => {
  it("builds Bitbucket Cloud addresses", () => {
    const l = codeHostLinks("bitbucket", "");
    expect(l.change("acme/api", 7)).toBe("https://bitbucket.org/acme/api/pull-requests/7");
    expect(l.commit("acme/api", "abc")).toBe("https://bitbucket.org/acme/api/commits/abc");
    expect(l.file("acme/api", "abc", "src/a.ts", 3, 9)).toBe("https://bitbucket.org/acme/api/src/abc/src/a.ts#lines-3:9");
  });
  it("builds Bitbucket Data Center addresses, for projects and personal repositories", () => {
    const l = codeHostLinks("bitbucket-dc", "https://git.acme.com/bitbucket/");
    expect(l.change("PAY/api", 7)).toBe("https://git.acme.com/bitbucket/projects/PAY/repos/api/pull-requests/7");
    expect(l.repo("~jo/api")).toBe("https://git.acme.com/bitbucket/users/jo/repos/api/browse");
    expect(l.branch("PAY/api", "gustwork/x")).toBe("https://git.acme.com/bitbucket/projects/PAY/repos/api/browse?at=refs%2Fheads%2Fgustwork%2Fx");
    expect(l.file("PAY/api", "abc", "src/a.ts", 3, 9)).toBe("https://git.acme.com/bitbucket/projects/PAY/repos/api/browse/src/a.ts?at=abc#3-9");
  });
  it("builds GitHub addresses", () => {
    const l = codeHostLinks("github", "https://github.com/");
    expect(l.change("acme/api", 7)).toBe("https://github.com/acme/api/pull/7");
    expect(l.branch("acme/api", "gustwork/fix-1")).toBe("https://github.com/acme/api/tree/gustwork/fix-1");
    expect(l.file("acme/api", "abc", "src/a b.ts", 3, 9)).toBe("https://github.com/acme/api/blob/abc/src/a%20b.ts#L3-L9");
  });
  it("builds GitLab addresses, on a self-managed server too", () => {
    const l = codeHostLinks("gitlab", "https://gitlab.acme.com");
    expect(l.change("acme/platform/api", 7)).toBe("https://gitlab.acme.com/acme/platform/api/-/merge_requests/7");
    expect(l.commit("acme/api", "abc")).toBe("https://gitlab.acme.com/acme/api/-/commit/abc");
    expect(l.file("acme/api", "abc", "src/a.ts", 3, 9)).toBe("https://gitlab.acme.com/acme/api/-/blob/abc/src/a.ts#L3-9");
    expect(codeHostLinks("gitlab", "").repo("acme/api")).toBe("https://gitlab.com/acme/api");
  });
});

describe("parseChangeNumber", () => {
  it("reads numbers and addresses from either host", () => {
    expect(parseChangeNumber(" 4821 ")).toBe(4821);
    expect(parseChangeNumber("#4821")).toBe(4821);
    expect(parseChangeNumber("!4821")).toBe(4821);
    expect(parseChangeNumber("https://github.com/acme/api/pull/5012/files")).toBe(5012);
    expect(parseChangeNumber("https://gitlab.com/acme/platform/api/-/merge_requests/5012#note_1")).toBe(5012);
    expect(parseChangeNumber("https://bitbucket.org/acme/api/pull-requests/5012/diff")).toBe(5012);
    expect(parseChangeNumber("https://git.acme.com/projects/PAY/repos/api/pull-requests/5012/overview")).toBe(5012);
    expect(parseChangeNumber("0")).toBeUndefined();
    expect(parseChangeNumber("https://github.com/acme/api/issues/5")).toBeUndefined();
  });
});

describe("chooseCodeHost", () => {
  const none = { gitlab: false };
  it("is GitHub when nothing says otherwise, and always when hosted", () => {
    expect(chooseCodeHost({}, none)).toBe("github");
    expect(chooseCodeHost({ GITLAB_TOKEN: "t", GUSTWORK_CODE_HOST: "gitlab" }, { gitlab: true }, true)).toBe("github");
  });
  it("follows the environment before what setup stored", () => {
    expect(chooseCodeHost({ GITLAB_TOKEN: "t" }, none)).toBe("gitlab");
    expect(chooseCodeHost({ GITLAB_TOKEN: "t", GITHUB_APP_ID: "1" }, none)).toBe("github");
    expect(chooseCodeHost({ GITHUB_TOKEN: "t" }, { gitlab: true })).toBe("github");
    expect(chooseCodeHost({}, { gitlab: true })).toBe("gitlab");
  });
  it("takes GUSTWORK_CODE_HOST over everything, and refuses a host it doesn't know", () => {
    expect(chooseCodeHost({ GUSTWORK_CODE_HOST: " GitLab ", GITHUB_APP_ID: "1" }, none)).toBe("gitlab");
    expect(() => chooseCodeHost({ GUSTWORK_CODE_HOST: "gitea" }, none)).toThrow(/github, gitlab, azure-devops, bitbucket/);
  });
  it("picks Bitbucket Cloud or Data Center by the address it is given", () => {
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t" }, none)).toBe("bitbucket");
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t", BITBUCKET_URL: "https://bitbucket.acme.com" }, none)).toBe("bitbucket-dc");
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t", GITHUB_TOKEN: "g" }, none)).toBe("github");
    expect(chooseCodeHost({ GUSTWORK_CODE_HOST: "bitbucket", BITBUCKET_URL: "https://bitbucket.acme.com" }, none)).toBe("bitbucket-dc");
    expect(chooseCodeHost({}, { gitlab: false, bitbucket: "bitbucket-dc" })).toBe("bitbucket-dc");
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t" }, { gitlab: false, bitbucket: "bitbucket-dc" })).toBe("bitbucket");
    expect(() => chooseCodeHost({ BITBUCKET_TOKEN: "t", GITLAB_TOKEN: "t" }, none)).toThrow(/GUSTWORK_CODE_HOST/);
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t", GITLAB_TOKEN: "t", GUSTWORK_CODE_HOST: "gitlab" }, none)).toBe("gitlab");
  });
});

describe("Azure DevOps", () => {
  it("names repositories organization/project/repository", () => {
    expect(isRepoPath("azure-devops", "acme/Payments/api")).toBe(true);
    expect(isRepoPath("azure-devops", "acme/Payments/api.web-2")).toBe(true);
    for (const bad of ["acme/api", "acme/Payments/api/more", "acme/My Project/api", "acme/_Payments/api", "acme/../api", "acme/./api"]) expect(isRepoPath("azure-devops", bad), bad).toBe(false);
    expect(REPO_PATH.test("acme/Payments/api")).toBe(true);
  });
  it("serves a change as a merge into its target, whose number reads back", () => {
    expect(changeRef("azure-devops", 7)).toBe("refs/pull/7/merge");
    expect(changeRefIsMerge("azure-devops")).toBe(true);
    expect(changeRefIsMerge("github")).toBe(false);
    expect(changeRefIsMerge("gitlab")).toBe(false);
    expect(changeRefNumber("refs/pull/7/merge")).toBe(7);
  });
  it("keeps git remotes under _git", () => {
    expect(repoGitPath("azure-devops", "acme/Payments/api")).toBe("acme/Payments/_git/api");
    expect(repoGitPath("github", "acme/api")).toBe("acme/api.git");
    expect(repoGitPath("gitlab", "acme/platform/api")).toBe("acme/platform/api.git");
  });
  it("links to Azure DevOps' pages, on dev.azure.com or a server", () => {
    const links = codeHostLinks("azure-devops", "");
    expect(links.repo("acme/Payments/api")).toBe("https://dev.azure.com/acme/Payments/_git/api");
    expect(links.change("acme/Payments/api", 12)).toBe("https://dev.azure.com/acme/Payments/_git/api/pullrequest/12");
    expect(links.commit("acme/Payments/api", "abc")).toBe("https://dev.azure.com/acme/Payments/_git/api/commit/abc");
    expect(links.branch("acme/Payments/api", "gustwork/x")).toBe("https://dev.azure.com/acme/Payments/_git/api?version=GBgustwork%2Fx");
    expect(links.file("acme/Payments/api", "abc", "src/a.ts", 3, 5)).toBe(
      "https://dev.azure.com/acme/Payments/_git/api?path=%2Fsrc%2Fa.ts&version=GCabc&line=3&lineEnd=5&lineStartColumn=1&lineEndColumn=1&lineStyle=plain&_a=contents",
    );
    expect(codeHostLinks("azure-devops", "https://ado.acme.com/tfs/").repo("DefaultCollection/Payments/api")).toBe("https://ado.acme.com/tfs/DefaultCollection/Payments/_git/api");
    expect(parseChangeNumber("https://dev.azure.com/acme/Payments/_git/api/pullrequest/4821")).toBe(4821);
  });
  it("uses pull request words and its own credential", () => {
    expect(codeHostTerms("azure-devops")).toMatchObject({ name: "Azure DevOps", change: "pull request", abbr: "PR", ci: "pipelines", credential: "Azure DevOps identity" });
  });
  it("is chosen when only it is configured, from .env or setup, and leaves GitHub and GitLab as they were", () => {
    const pat = { AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_TOKEN: "x" };
    expect(chooseCodeHost(pat, { gitlab: false })).toBe("azure-devops");
    expect(chooseCodeHost({ AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_MANAGED_IDENTITY: "1" }, { gitlab: false })).toBe("azure-devops");
    expect(chooseCodeHost({ AZURE_DEVOPS_TOKEN: "x" }, { gitlab: false })).toBe("github"); // no organization
    expect(chooseCodeHost({ ...pat, GITHUB_TOKEN: "ghp" }, { gitlab: false })).toBe("github");
    expect(chooseCodeHost({ ...pat, GITLAB_TOKEN: "glpat" }, { gitlab: false })).toBe("gitlab");
    expect(chooseCodeHost({ ...pat, GUSTWORK_CODE_HOST: "azure-devops", GITHUB_TOKEN: "ghp" }, { gitlab: false })).toBe("azure-devops");
    expect(chooseCodeHost({}, { gitlab: false, azureDevOps: true })).toBe("azure-devops");
    expect(chooseCodeHost({}, { gitlab: true, azureDevOps: true })).toBe("gitlab");
    expect(chooseCodeHost({}, { gitlab: false, azureDevOps: true }, true)).toBe("github");
    expect(chooseCodeHost({}, { gitlab: false })).toBe("github");
  });
});

describe("codeHostScopePath", () => {
  it("keeps a group, workspace/project or project path, without surrounding slashes or spaces", () => {
    expect(codeHostScopePath("acme/payments")).toBe("acme/payments");
    expect(codeHostScopePath("  /acme/payments/ ")).toBe("acme/payments");
    expect(codeHostScopePath("acme / PAY")).toBe("acme/PAY");
    expect(codeHostScopePath("Fabrikam Fiber")).toBe("Fabrikam Fiber");
  });

  it("reads nothing as the connection for every repository", () => {
    expect(codeHostScopePath("")).toBe("");
    expect(codeHostScopePath(" / ")).toBe("");
  });

  it("refuses paths no code host accepts", () => {
    expect(() => codeHostScopePath("acme//payments")).toThrow(/empty/);
    expect(() => codeHostScopePath("acme/../other")).toThrow(/\.\./);
    expect(() => codeHostScopePath("acme?x=1")).toThrow(/\?/);
    expect(() => codeHostScopePath("acme\\payments")).toThrow();
    expect(() => codeHostScopePath("a\nb")).toThrow();
    expect(() => codeHostScopePath("a".repeat(256))).toThrow(/255/);
  });
});

describe("connectedCodeHosts", () => {
  it("is the default host alone on a single-host install, and GitHub alone when hosted", () => {
    expect(connectedCodeHosts({}, { gitlab: false })).toEqual(["github"]);
    expect(connectedCodeHosts({ GITLAB_TOKEN: "t" }, { gitlab: false })).toEqual(["gitlab"]);
    expect(connectedCodeHosts({ GITHUB_APP_ID: "1", GITLAB_TOKEN: "t" }, { gitlab: true, azureDevOps: true }, true)).toEqual(["github"]);
  });
  it("lists every connected host, the default first", () => {
    expect(connectedCodeHosts({ GITHUB_APP_ID: "1" }, { gitlab: true })).toEqual(["github", "gitlab"]);
    expect(connectedCodeHosts({}, { gitlab: true, github: true })).toEqual(["gitlab", "github"]);
    expect(connectedCodeHosts({ GUSTWORK_CODE_HOST: "azure-devops", GITHUB_TOKEN: "g", AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_TOKEN: "p" }, { gitlab: true, bitbucket: "bitbucket-dc" })).toEqual(["azure-devops", "github", "gitlab", "bitbucket-dc"]);
  });
  it("takes one Bitbucket, the environment's before the stored one", () => {
    expect(connectedCodeHosts({ GITHUB_APP_ID: "1", BITBUCKET_TOKEN: "t" }, { gitlab: false, bitbucket: "bitbucket-dc" })).toEqual(["github", "bitbucket"]);
  });
});

describe("workspaceCodeHost", () => {
  it("is the workspace's own host, else the install's default", () => {
    expect(workspaceCodeHost("gitlab", "github")).toBe("gitlab");
    expect(workspaceCodeHost(null, "github")).toBe("github");
    expect(workspaceCodeHost("gitea", "gitlab")).toBe("gitlab");
  });
  it("is stored only once the install reaches more than one host", () => {
    expect(storedWorkspaceCodeHost("github", ["github"])).toBeNull();
    expect(storedWorkspaceCodeHost("github", ["github", "gitlab"])).toBe("github");
    expect(storedWorkspaceCodeHost("gitlab", ["github", "gitlab"])).toBe("gitlab");
  });
});

describe("chooseCodeHost with several stored connections (gustwork#212)", () => {
  it("keeps the connection made first as the default", () => {
    const first = firstStoredHost([
      ["gitlab", new Date("2026-12-01")],
      ["github", new Date("2026-06-01")],
      ["azure-devops", undefined],
    ]);
    expect(first).toBe("github");
    expect(chooseCodeHost({}, { gitlab: true, github: true, first })).toBe("github");
    expect(connectedCodeHosts({}, { gitlab: true, github: true, first })).toEqual(["github", "gitlab"]);
    expect(firstStoredHost([])).toBeNull();
  });
  it("lets only GUSTWORK_CODE_HOST move the default off a stored connection", () => {
    expect(chooseCodeHost({ GUSTWORK_CODE_HOST: "gitlab" }, { gitlab: true, github: true, first: "github" })).toBe("gitlab");
    expect(chooseCodeHost({ GUSTWORK_CODE_HOST: "gitlab", GITLAB_TOKEN: "t" }, { gitlab: false, github: true, first: "github" })).toBe("gitlab");
  });
  it("keeps a stored connection the default when another host is added in .env", () => {
    // A GitHub App made from setup, then GITLAB_TOKEN in .env to add GitLab beside it.
    const stored = { gitlab: false, github: true, first: "github" as const };
    expect(chooseCodeHost({}, stored)).toBe("github");
    expect(chooseCodeHost({ GITLAB_TOKEN: "t" }, stored)).toBe("github");
    expect(chooseCodeHost({ BITBUCKET_TOKEN: "t" }, stored)).toBe("github");
    expect(chooseCodeHost({ AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_TOKEN: "x" }, stored)).toBe("github");
    expect(connectedCodeHosts({ GITLAB_TOKEN: "t" }, stored)).toEqual(["github", "gitlab"]);
    // GitLab from setup, then GITHUB_TOKEN in .env.
    expect(chooseCodeHost({ GITHUB_TOKEN: "t" }, { gitlab: true, first: "gitlab" })).toBe("gitlab");
    // Nothing stored: the environment decides, as before.
    expect(chooseCodeHost({ GITLAB_TOKEN: "t" }, { gitlab: false, first: null })).toBe("gitlab");
  });
});

describe("the recorded default host (gustwork#212)", () => {
  it("keeps GitLab from .env the default when GitHub is added in .env", () => {
    // A self-hosted install on GITLAB_TOKEN alone: the worker records GitLab.
    expect(defaultHostToRecord({ GITLAB_TOKEN: "t" }, { gitlab: false })).toBe("gitlab");
    const stored = { gitlab: false, recorded: "gitlab" as const };
    expect(defaultHostToRecord({ GITLAB_TOKEN: "t" }, stored)).toBeNull();
    // Then GitHub in .env beside it.
    expect(chooseCodeHost({ GITLAB_TOKEN: "t", GITHUB_TOKEN: "x" }, stored)).toBe("gitlab");
    expect(chooseCodeHost({ GITLAB_TOKEN: "t", GITHUB_APP_ID: "1" }, stored)).toBe("gitlab");
    expect(connectedCodeHosts({ GITLAB_TOKEN: "t", GITHUB_TOKEN: "x" }, stored)).toEqual(["gitlab", "github"]);
    expect(defaultHostToRecord({ GITLAB_TOKEN: "t", GITHUB_TOKEN: "x" }, stored)).toBeNull();
  });
  it("keeps GitHub from .env the default when GitLab is connected in setup", () => {
    expect(defaultHostToRecord({ GITHUB_APP_ID: "1" }, { gitlab: false })).toBe("github");
    const stored = { gitlab: true, first: "gitlab" as const, recorded: "github" as const };
    expect(chooseCodeHost({ GITHUB_APP_ID: "1" }, stored)).toBe("github");
    expect(connectedCodeHosts({ GITHUB_APP_ID: "1" }, stored)).toEqual(["github", "gitlab"]);
  });
  it("lets GUSTWORK_CODE_HOST override it, and is ignored once its host is gone", () => {
    expect(chooseCodeHost({ GUSTWORK_CODE_HOST: "github", GITLAB_TOKEN: "t", GITHUB_TOKEN: "x" }, { gitlab: false, recorded: "gitlab" })).toBe("github");
    // Switched from GitLab to GitHub in .env: the recorded GitLab no longer counts, and GitHub is recorded.
    const switched = { gitlab: false, recorded: "gitlab" as const };
    expect(chooseCodeHost({ GITHUB_TOKEN: "x" }, switched)).toBe("github");
    expect(defaultHostToRecord({ GITHUB_TOKEN: "x" }, switched)).toBe("github");
  });
  it("records nothing until a host is configured, and nothing when hosted", () => {
    expect(defaultHostToRecord({}, { gitlab: false })).toBeNull();
    expect(configuredCodeHosts({}, { gitlab: false })).toEqual([]);
    expect(defaultHostToRecord({ GITHUB_APP_ID: "1" }, { gitlab: false }, true)).toBeNull();
  });
  it("treats Bitbucket Cloud and Data Center as one connection", () => {
    const env = { BITBUCKET_TOKEN: "t", BITBUCKET_URL: "https://bitbucket.acme.com", GITHUB_TOKEN: "x" };
    expect(chooseCodeHost(env, { gitlab: false, recorded: "bitbucket" })).toBe("bitbucket-dc");
  });
});

describe("mixedHostTerms (gustwork#212)", () => {
  it("keeps one host's words, and says both when hosts call a change differently", () => {
    expect(mixedHostTerms(["github"])).toEqual(codeHostTerms("github"));
    expect(mixedHostTerms(["github", "bitbucket"])).toMatchObject({ abbrs: "PRs", name: "your code hosts" });
    expect(mixedHostTerms(["github", "gitlab"])).toMatchObject({ abbrs: "PRs and MRs", Changes: "Pull and merge requests", ci: "CI" });
  });
});
