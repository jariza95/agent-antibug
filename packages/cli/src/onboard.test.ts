import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkApproval } from "@antibug/core";
import { buildProgram } from "./program";

const DEMO = fileURLToPath(new URL("../../../examples/demo-shop", import.meta.url));

async function run(args: string[]) {
  let out = "";
  let err = "";
  const program = buildProgram({ out: (t) => (out += t), err: (t) => (err += t) });
  const code = await program.parseAsync(["node", "agent-antibug", ...args]).then(
    () => 0,
    (e: { exitCode?: number }) => e.exitCode ?? 1,
  );
  return { out, err, code };
}

describe("onboard and approve", () => {
  const dir = mkdtempSync(join(tmpdir(), "antibug-onboard-"));
  const draft = join(dir, "system-profile.draft.yaml");
  const profile = join(dir, "system-profile.yaml");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes a draft and does not overwrite it without --force", async () => {
    const args = ["onboard", DEMO, "--out", draft, "--repo", "demo/demo-shop"];
    expect((await run(args)).out).toContain("Found 5 services: api, postgres, redis, web, worker");
    const again = await run(args);
    expect(again.code).toBe(1);
    expect(again.err).toContain("--force");
  });

  it("refuses to approve while criticality is empty, listing each field", async () => {
    const result = await run(["profile", "approve", draft, "--by", "@me"]);
    expect(result.code).toBe(1);
    for (let i = 0; i < 5; i++) expect(result.err).toContain(`services[${i}].criticality: required field is empty`);
  });

  it("approves a completed draft and detects later edits", async () => {
    writeFileSync(draft, readFileSync(draft, "utf8").replace(/criticality: null/g, "criticality: 3"));
    expect((await run(["profile", "approve", draft, "--by", "@me"])).code).toBe(0);
    const approved = readFileSync(profile, "utf8");
    expect(checkApproval(approved).status).toBe("approved");
    expect(approved).not.toContain("confidence:");
    expect(approved).not.toContain("Draft generated");
    expect(checkApproval(approved.replace("criticality: 3", "criticality: 1"))).toEqual({
      status: "not_approved",
      reason: "modified after approval",
    });
    // Comments and layout do not count as changes.
    expect(checkApproval(`# a note\n${approved}`).status).toBe("approved");
    // Re-approving in place is allowed; replacing another file needs --force.
    expect((await run(["profile", "approve", profile, "--by", "@me"])).code).toBe(0);
    expect((await run(["profile", "approve", draft, "--by", "@me"])).code).toBe(1);
  });

  it("fails on a folder that does not exist", async () => {
    const result = await run(["onboard", join(dir, "nope"), "--out", join(dir, "x.yaml")]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("is not a folder");
  });
});
