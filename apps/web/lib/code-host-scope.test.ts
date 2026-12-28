import { describe, expect, it } from "vitest";
import { formScopePath, saveConnection } from "./code-host-scope";

const form = (scope?: string) => {
  const fd = new FormData();
  if (scope !== undefined) fd.set("scope", scope);
  return fd;
};

describe("formScopePath", () => {
  it("reads the scope field, and no field as every repository", () => {
    expect(formScopePath(form(" /acme/payments/ "))).toBe("acme/payments");
    expect(formScopePath(form())).toBe("");
  });
});

describe("saveConnection", () => {
  it("names the one-connection limit when the organization already has another scope", async () => {
    const taken = Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("duplicate key"), { code: "23505", constraint: "gitlab_connections_organization_id_unique" }) });
    await expect(saveConnection("GitLab", () => Promise.reject(taken))).rejects.toThrow("GitLab is already connected with another scope");
  });

  it("passes other failures through", async () => {
    const other = Object.assign(new Error("duplicate key"), { code: "23505", constraint: "something_else" });
    await expect(saveConnection("GitLab", () => Promise.reject(other))).rejects.toBe(other);
    await expect(saveConnection("GitLab", async () => 7)).resolves.toBe(7);
  });
});
