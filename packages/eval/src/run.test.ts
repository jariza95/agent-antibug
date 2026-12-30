import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parseProfile } from "@antibug/core";
import { FakeDecisionEngine, type DecisionEngine } from "@antibug/decider";
import { PiiUnavailableError, type PiiScrubber } from "@antibug/integrations";
import { FakeLlm, type FakeCall } from "../../pipeline/src/testing";
import type { DatasetRow } from "./dataset";
import { bestInput, buildReport, profileThresholds, suggest } from "./report";
import { runEvaluation, type RunOptions } from "./run";
import { applyChanges } from "./write";

const source = readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8");
const parsed = parseProfile(source);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const root = mkdtempSync(join(tmpdir(), "antibug-eval-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folder = 0;
const cacheDir = () => join(root, String(folder++));

const row = (id: string, images: string[] = [], split: DatasetRow["split"] = "eval"): DatasetRow => ({
  id,
  language: "es",
  text: `El botón de pagar no hace nada cuando intento comprar la taza número ${id}`,
  images,
  labels: { layer: "unknown", service: "unknown", severity: "cosmetic", complete: false, blocked: false, dup_group: id },
  split,
  gold: false,
  reviewed: false,
});

const llm = () =>
  new FakeLlm((call: FakeCall) => {
    if (call.system.startsWith("Translate")) return "The pay button does nothing";
    if (call.system.startsWith("Identify")) return { language: "es" };
    if (call.system.startsWith("Describe")) {
      return { description: "A checkout error", visibleText: "Error 500", errorMessages: ["Error 500"], uiLocation: null };
    }
    return {
      symptom: "The pay button does nothing",
      expected: null,
      actual: null,
      steps: [],
      environment: { browser: null, os: null, device: null, appVersion: null },
      errorMessages: [],
    };
  });

const pii: PiiScrubber = { anonymize: async (text) => ({ text, entities: [] }) };
const datasetDir = new URL("../../../eval/dataset.jsonl", import.meta.url);

function options(overrides: Partial<RunOptions> = {}) {
  const model = llm();
  const decider = new FakeDecisionEngine();
  const run: RunOptions = {
    rows: [row("es-001"), row("es-002", ["images/es-031.png"])],
    datasetDir,
    profile,
    inputs: ["translated"],
    deps: { llm: model, vision: model, deciders: { fake: decider }, pii, redact: async (data: Uint8Array) => Buffer.from(data) },
    cacheDir: cacheDir(),
    ...overrides,
  };
  return { run, model, decider };
}

describe("runEvaluation", () => {
  it("runs the pipeline on every report and keeps the answers", async () => {
    const { run } = options();
    const { records, failed } = await runEvaluation(run);
    expect(failed).toBe(0);
    expect(records.map((r) => [r.id, r.hasImage, r.detected, r.flags])).toEqual(
      expect.arrayContaining([
        ["es-001", false, "es", []],
        ["es-002", true, "es", []],
      ]),
    );
    expect(Object.keys(records[0]!.answers!)).toEqual(["layer", "service", "severity", "frustration", "complete", "blocked"]);
  });

  it("answers a repeated run from the cache, without calling the models", async () => {
    const first = options();
    const before = await runEvaluation(first.run);
    const again = options({ cacheDir: first.run.cacheDir });
    const after = await runEvaluation(again.run);
    expect(again.model.calls).toEqual([]);
    expect(again.decider.requests).toEqual([]);
    expect(after.records).toEqual(before.records);
  });

  it("also measures without the image, and each input of the Decider", async () => {
    const { run, decider } = options({ inputs: ["translated", "original"], compareImages: true });
    const { records } = await runEvaluation(run);
    const of = (id: string) => records.filter((r) => r.id === id).map((r) => `${r.input} ${r.sendImages}`);
    expect(of("es-001")).toEqual(["translated true", "original true"]);
    expect(of("es-002")).toEqual(["translated true", "translated false", "original true", "original false"]);
    expect(decider.requests.filter((r) => r.images?.length)).toHaveLength(2);
  });

  it("leaves out reports whose services failed, and stops after three in a row", async () => {
    const down: DecisionEngine = {
      model: "fake",
      health: async () => false,
      evaluate: async () => {
        throw new Error("connection refused");
      },
    };
    const rows = ["es-001", "es-002", "es-003", "es-004", "es-005"].map((id) => row(id));
    const base = options({ rows }).run;
    const result = await runEvaluation({ ...base, deps: { ...base.deps, deciders: { fake: down } } });
    expect(result).toEqual({ records: [], failed: 3, stopped: true });

    const noPresidio: PiiScrubber = {
      anonymize: async () => {
        throw new PiiUnavailableError("down");
      },
    };
    const without = await runEvaluation({ ...options().run, deps: { ...base.deps, pii: noPresidio } });
    expect(without.records).toEqual([]);
  });
});

describe("report", () => {
  const rows = ["calibration", "eval"].flatMap((split) =>
    Array.from({ length: 4 }, (_, i) => row(`es-${split === "eval" ? 1 : 2}0${i}`, [], split as DatasetRow["split"])),
  );

  it("fits thresholds on the calibration block and writes the Markdown", async () => {
    const { run } = options({ rows, inputs: ["translated", "original"] });
    const { records } = await runEvaluation(run);
    // The fake always answers "unknown" and "no" with certainty, which matches these labels.
    const suggestions = suggest(records.filter((r) => r.input === "translated"), 0.9, 4);
    expect(suggestions.find((s) => s.question === "layer")).toMatchObject({ threshold: 0, evaluation: { precision: 1 } });
    // It never says yes, so no threshold for "complete" can be fitted.
    expect(suggestions.find((s) => s.question === "complete")!.threshold).toBeNull();
    expect(profileThresholds(suggestions)).toEqual({ aiFixConfidence: 0 });
    expect(bestInput(records)).toBe("original");

    const { markdown, data } = buildReport(records, { profile, date: "2026-01-01", notes: ["a note"], minSupport: 4 });
    expect(markdown).toContain("## fake, `decider.input: translated`");
    expect(markdown).toContain("## fake: translated against original");
    expect(markdown).toContain("| layer | 4 | 100 % | 0.00 | - |");
    expect((data["runs"] as unknown[]).length).toBe(2);
  });
});

describe("applyChanges", () => {
  it("changes only the thresholds and keeps the comments", () => {
    const changed = applyChanges(source, { complete: 0.3, deciderInput: "original" });
    const result = parseProfile(changed);
    expect(result.ok && result.profile.thresholds).toMatchObject({ complete: 0.3, aiFixConfidence: 0.85 });
    expect(result.ok && result.profile.decider.input).toBe("original");
    expect(changed).toContain("# translated | original");
    expect(changed).toContain("# P4 below 20");
  });
});
