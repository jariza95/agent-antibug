import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { validateDataset, type DatasetRow, type Requirements } from "../packages/eval/src/dataset";

const NONE: Requirements = {
  minRows: 0,
  minGold: 0,
  minWithImages: 0,
  minPii: 0,
  minInjection: 0,
  languages: { es: 1, en: 0, ptFr: 0 },
};

const row: DatasetRow = {
  id: "es-001",
  language: "es",
  text: "el botón de pagar no hace nada",
  images: [],
  labels: { layer: "frontend", service: "storefront-web", severity: "critical", complete: true, blocked: true, dup_group: "a" },
  split: "eval",
  gold: false,
  reviewed: false,
};

describe("validateDataset", () => {
  const dir = mkdtempSync(join(tmpdir(), "antibug-dataset-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function errors(lines: (object | string)[], requirements = NONE): string[] {
    const file = join(dir, "dataset.jsonl");
    writeFileSync(file, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
    return validateDataset(pathToFileURL(file), requirements).errors;
  }

  it("accepts a valid row", () => {
    expect(errors([row])).toEqual([]);
  });

  it("rejects broken JSON and unknown labels", () => {
    expect(errors(["{"])[0]).toContain("invalid JSON");
    expect(errors([{ ...row, labels: { ...row.labels, service: "billing" } }])[0]).toContain("labels.service");
  });

  it("detects duplicate ids and texts and missing images", () => {
    const found = errors([row, { ...row, images: ["images/missing.png"] }]).join("\n");
    expect(found).toContain("duplicate id");
    expect(found).toContain("duplicate text");
    expect(found).toContain("image not found");
  });

  it("does not allow a dup_group in both blocks", () => {
    const other = { ...row, id: "es-002", text: "otro texto", split: "calibration" };
    expect(errors([row, other]).join()).toContain("in both blocks");
  });

  it("requires the minimums", () => {
    expect(errors([row], { ...NONE, minRows: 2 })).toEqual(["reports: 1, at least 2 required"]);
  });

  it("the repository dataset satisfies R16.7", () => {
    expect(validateDataset(new URL("./dataset.jsonl", import.meta.url)).errors).toEqual([]);
  });
});
