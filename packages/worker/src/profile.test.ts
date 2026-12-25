import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireApprovedProfile } from "./profile";

describe("worker profile gate", () => {
  it("refuses a missing or unapproved profile", () => {
    const demo = fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url));
    expect(() => requireApprovedProfile(demo)).toThrow("not approved");
    expect(() => requireApprovedProfile(`${demo}.missing`)).toThrow("not found");
  });
});
