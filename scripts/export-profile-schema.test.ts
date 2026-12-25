import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { profileJsonSchema, SCHEMA_FILE } from "./export-profile-schema";

describe("profile JSON Schema", () => {
  it("the published file is up to date (if it fails: `pnpm schema:profile`)", () => {
    expect(readFileSync(SCHEMA_FILE, "utf8").replaceAll("\r\n", "\n")).toBe(profileJsonSchema());
  });
});
