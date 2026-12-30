import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterAll, describe, expect, it } from "vitest";
import { parseProfile } from "@antibug/core";
import { FakeDecisionEngine } from "@antibug/decider";
import type { EvalDeps } from "@antibug/eval";
import { FakeLlm } from "../../pipeline/src/testing";
import { addEvalCommand, decidersFor } from "./eval";

const demo = fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "antibug-cli-eval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const deps: EvalDeps = {
  llm: new FakeLlm(() => ({
    symptom: "Login fails",
    expected: null,
    actual: null,
    steps: [],
    environment: { browser: null, os: null, device: null, appVersion: null },
    errorMessages: [],
  })),
  deciders: { fake: new FakeDecisionEngine() },
  redact: async (data: Uint8Array) => Buffer.from(data), pii: { anonymize: async (text) => ({ text, entities: [] }) },
  embed: async () => [1, 0],
};

describe("agent-antibug eval", () => {
  it("writes the results and, with --write, the thresholds", async () => {
    const profile = join(dir, "profile.yaml");
    copyFileSync(demo, profile);
    const dataset = join(dir, "dataset.jsonl");
    const rows = Array.from({ length: 80 }, (_, i) => ({
      id: `en-${100 + i}`,
      language: "en",
      text: `I cannot log in to the shop although the password that I am using is the correct one, attempt ${i}`,
      images: [],
      labels: { layer: "unknown", service: "unknown", severity: "cosmetic", complete: false, blocked: false, dup_group: `g${i}` },
      split: i % 2 ? "eval" : "calibration",
      gold: false,
      reviewed: false,
    }));
    writeFileSync(dataset, rows.map((r) => JSON.stringify(r)).join("\n"));

    let output = "";
    const program = new Command().exitOverride();
    addEvalCommand(program, { out: (t) => (output += t), err: () => {} }, deps);
    const out = join(dir, "results");
    await program.parseAsync(
      ["eval", "--dataset", dataset, "--profile", profile, "--out", out, "--cache", join(dir, "cache"), "--llm-per-minute", "100000", "--write", "--dedup"],
      { from: "user" },
    );

    expect(output).toContain("## fake, `decider.input: translated`");
    expect(output).toContain("## Deduplication");
    expect(readdirSync(out).sort()).toEqual([expect.stringMatching(/\.json$/), expect.stringMatching(/\.md$/)]);
    // Every answer of the fake is right, so the lowest threshold reaches any precision.
    const written = parseProfile(readFileSync(profile, "utf8"));
    expect(written.ok && written.profile.thresholds.aiFixConfidence).toBe(0);
  });

  it("asks for a name and a URL for each Decider model", () => {
    expect(Object.keys(decidersFor("small=http://a:8000,big=http://b:8000", {}, () => {}))).toEqual(["small", "big"]);
    expect(() => decidersFor("small", {}, () => {})).toThrow(/name=url/);
  });
});
