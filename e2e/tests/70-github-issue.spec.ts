import { sessionsTitled } from "../src/db";
import { env } from "../src/env";
import { PLAN_MINUTES } from "../src/flows";
import { createIssue, issueComments } from "../src/github";
import { awaitRun, expectPlanVersion } from "../src/gustwork";
import { expect, test } from "../src/scenario";
import { deliverGitHubEvent } from "../src/webhook";

test("Started from a GitHub issue", async ({ page, scenario }) => {
  const issue = await scenario.step("A person opens an issue and labels it `gustwork`", async () => {
    const created = await createIssue({
      title: "Add a repeat helper to src/text.ts",
      body: "`repeat(text, times)` should return `text` repeated `times` times and throw a RangeError for a negative count. Tests next to the existing ones in src/text.test.ts.",
      labels: ["gustwork"],
    });
    // GitHub can't reach an install on a CI runner; the suite delivers the event GitHub sends for the label.
    const delivery = await deliverGitHubEvent("issues", {
      action: "labeled",
      label: { name: "gustwork" },
      repository: { full_name: env.repo },
      issue: { number: created.number, html_url: created.html_url, title: created.title, body: created.body },
      sender: { login: created.user.login },
    });
    expect(delivery.status, JSON.stringify(delivery.body)).toBe(202);
    expect(delivery.body.started, "Gustwork started a plan for the issue").toBe("plan");
    scenario.note("issue", created.html_url);
    return created;
  });

  const session = await scenario.step("Gustwork starts a plan session for the issue", async () => {
    let found: Awaited<ReturnType<typeof sessionsTitled>>[number] | undefined;
    await expect.poll(async () => (found = (await sessionsTitled(`#${issue.number} `))[0]), { message: `a session titled "#${issue.number} …"`, timeout: 60_000 }).toBeTruthy();
    scenario.follow(found!.id);
    await awaitRun(scenario, "The plan run", found!.id, ["plan"], 0, ["succeeded"], PLAN_MINUTES);
    return found!;
  });

  await scenario.step("The plan is in Gustwork", async () => {
    await page.goto(`/w/${session.workspaceId}/s/${session.id}`);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(`#${issue.number}`);
    await expectPlanVersion(page, 1);
    await expect(page.locator(".plan-doc")).toContainText(/repeat/);
  });

  await scenario.step("Gustwork comments on the issue with a link to the plan", async () => {
    await expect
      .poll(async () => (await issueComments(issue.number)).map((c) => c.body).find((b) => b.includes("Gustwork wrote a plan for this issue")), { message: "Gustwork's comment on the issue", timeout: 120_000 })
      .toContain(`/s/${session.id}`);
  });
});
