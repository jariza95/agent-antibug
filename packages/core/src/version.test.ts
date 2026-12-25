import { describe, expect, it } from "vitest";
import { APP_NAME, VERSION } from "./index";

describe("core version", () => {
  it("exposes the application name", () => {
    expect(APP_NAME).toBe("agent-antibug");
  });

  it("exposes a semver version", () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
