import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseProfile } from "@antibug/core";
import { FakeDecisionEngine } from "@antibug/decider";
import { cosine, duplicatesSection, evaluateDuplicates, pairwise } from "./duplicates";
import type { EvalRecord } from "./run";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const dir = mkdtempSync(join(tmpdir(), "antibug-duplicates-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const record = (group: string, symptom: string): EvalRecord => ({
  model: "fake",
  input: "translated",
  sendImages: true,
  id: symptom,
  language: "en",
  split: "eval",
  hasImage: false,
  labels: { layer: "backend", service: "checkout-api", severity: "minor", complete: true, blocked: false, dup_group: group },
  detected: "en",
  flags: [],
  answers: {},
  facts: { symptom, errorMessages: [] },
});

describe("pairwise", () => {
  it("counts the pairs put together and those that should be", () => {
    expect(pairwise([1, 1, 1, 2], ["a", "a", "b", "b"])).toEqual({ precision: 1 / 3, recall: 1 / 2, samePairs: 2 });
    expect(pairwise([1, 2], ["a", "b"])).toEqual({ precision: null, recall: null, samePairs: 0 });
  });

  it("measures the similarity of two vectors", () => {
    expect(cosine([1, 0], [2, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
  });
});

describe("evaluateDuplicates", () => {
  it("groups the reports as they arrive and reuses the embeddings", async () => {
    const records = [record("pay", "pay 1"), record("search", "search 1"), record("pay", "pay 2")];
    const embed = vi.fn(async (text: string) => (text.startsWith("pay") ? [1, 0] : [0, 1]));
    const options = { profile, embed, decider: new FakeDecisionEngine({ same_bug: { type: "noul", noul: 0.99 } }), cacheDir: dir };

    const result = await evaluateDuplicates(records, options);
    expect(result).toMatchObject({
      reports: 3,
      groups: 2,
      samePairs: 1,
      confirmed: { precision: 1, recall: 1 },
      similar: { sameBug: 1, otherBug: 0 },
    });
    await evaluateDuplicates(records, options);
    expect(embed).toHaveBeenCalledTimes(3);
    expect(duplicatesSection(result)).toContain("| Recall: pairs of the same bug put together | 100 % |");
  });
});
