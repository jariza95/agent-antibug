import { describe, expect, it } from "vitest";
import { moduleOf } from "./modules";

describe("moduleOf", () => {
  it.each([
    ["/payments", "checkout"],
    ["/orders", "checkout"],
    ["/products/3", "catalog"],
    ["/login", "auth"],
    ["/me", "auth"],
    ["/health", "other"],
    ["/members", "other"],
  ])("tags %s as %s", (path, module) => {
    expect(moduleOf(path)).toBe(module);
  });
});
