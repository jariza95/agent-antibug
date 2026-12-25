import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { approveProfile } from "@antibug/core";
import { profilePathFromEnv, readApproval } from "./profile";
import { buildServer } from "./server";

const DEMO = readFileSync(
  fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)),
  "utf8",
);

describe("profile gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "antibug-api-"));
  const path = join(dir, "system-profile.yaml");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const health = () => buildServer({ profileStatus: () => readApproval(path) }).inject({ url: "/health" });

  it("responds 503 while there is no approved profile, and recovers without a restart", async () => {
    const missing = await health();
    expect(missing.statusCode).toBe(503);
    expect(missing.json()).toMatchObject({ status: "down", profile: "not_approved", profileReason: "not found" });

    writeFileSync(path, DEMO);
    expect((await health()).json()).toMatchObject({ profile: "not_approved", profileReason: "not approved" });

    const approval = approveProfile(DEMO, { by: "@me", at: "2026-01-01T00:00:00.000Z" });
    if (!approval.ok) throw new Error("demo profile must be approvable");
    writeFileSync(path, approval.yaml);
    const approved = await health();
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: "ok", profile: "approved" });
    expect(approved.json()).not.toHaveProperty("profileReason");
  });

  it("takes the path from ANTIBUG_PROFILE", () => {
    expect(profilePathFromEnv({ ANTIBUG_PROFILE: path })).toBe(path);
  });
});
