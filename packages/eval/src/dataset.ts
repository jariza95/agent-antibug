/** Format of `eval/dataset.jsonl` and the rules it must satisfy (R16.7). */
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

export const LAYERS = [
  "frontend",
  "backend",
  "database",
  "architecture",
  "infrastructure",
  "server_outage",
  "unknown",
] as const;

/** Ids from `examples/demo-shop` (design.md §5.1), plus `unknown`. */
export const SERVICES = [
  "storefront-web",
  "checkout-api",
  "catalog-api",
  "auth-api",
  "order-worker",
  "orders-db",
  "queue",
  "payment-provider",
  "unknown",
] as const;

export const SEVERITIES = ["cosmetic", "minor", "major", "critical"] as const;

export const DatasetRowSchema = z.strictObject({
  id: z.string().regex(/^(es|en|pt|fr)-\d{3,}$/),
  language: z.enum(["es", "en", "pt", "fr"]),
  text: z.string().trim().min(3),
  /** Paths relative to the dataset folder. */
  images: z.array(z.string().regex(/^images\/[\w-]+\.(png|jpg|jpeg|webp)$/)),
  labels: z.strictObject({
    layer: z.enum(LAYERS),
    service: z.enum(SERVICES),
    severity: z.enum(SEVERITIES),
    complete: z.boolean(),
    blocked: z.boolean(),
    dup_group: z.string().min(1),
  }),
  split: z.enum(["calibration", "eval"]),
  /** Reference subset: reviewed by hand, one by one. */
  gold: z.boolean(),
  /** `true` only when a person has checked the labels. */
  reviewed: z.boolean(),
  /** Cases for the security tests. */
  tags: z.array(z.enum(["pii", "injection"])).optional(),
  /** Labels that are known; without it, all of them. Rows from dashboard corrections know only some. */
  known: z.array(z.enum(["layer", "service", "severity", "complete", "blocked"])).optional(),
});

export type DatasetRow = z.infer<typeof DatasetRowSchema>;

export interface Requirements {
  minRows: number;
  minGold: number;
  minWithImages: number;
  minPii: number;
  minInjection: number;
  /** Expected share per language, with a margin of ±5 points. */
  languages: { es?: number; en?: number; ptFr?: number };
}

export const R16_7: Requirements = {
  minRows: 1000,
  minGold: 120,
  minWithImages: 30,
  minPii: 2,
  minInjection: 2,
  languages: { es: 0.6, en: 0.3, ptFr: 0.1 },
};

export interface Validation {
  rows: DatasetRow[];
  errors: string[];
}

export function validateDataset(file: URL, requirements: Requirements = R16_7): Validation {
  const rows: DatasetRow[] = [];
  const errors: string[] = [];
  const ids = new Set<string>();
  const texts = new Map<string, string>();
  const groups = new Map<string, DatasetRow>();

  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (line.trim() === "") return;
      const at = `line ${index + 1}`;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        errors.push(`${at}: invalid JSON`);
        return;
      }
      const parsed = DatasetRowSchema.safeParse(json);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) errors.push(`${at}: ${issue.path.join(".")}: ${issue.message}`);
        return;
      }
      const row = parsed.data;
      rows.push(row);

      if (ids.has(row.id)) errors.push(`${at}: duplicate id ${row.id}`);
      ids.add(row.id);
      if (!row.id.startsWith(`${row.language}-`)) errors.push(`${at}: id ${row.id} does not match the language`);

      const key = row.text.trim().toLowerCase().replace(/\s+/g, " ");
      const twin = texts.get(key);
      if (twin) errors.push(`${at}: duplicate text of ${twin}`);
      texts.set(key, row.id);

      for (const image of row.images) {
        if (!existsSync(new URL(image, file))) errors.push(`${at}: image not found ${image}`);
      }

      // The same bug cannot be in both the calibration block and the evaluation block.
      const first = groups.get(row.labels.dup_group);
      if (!first) groups.set(row.labels.dup_group, row);
      else {
        if (first.split !== row.split) errors.push(`${at}: dup_group ${row.labels.dup_group} is in both blocks`);
        if (first.labels.layer !== row.labels.layer || first.labels.service !== row.labels.service) {
          errors.push(`${at}: dup_group ${row.labels.dup_group} has a different layer or service than ${first.id}`);
        }
      }
    });

  const count = (test: (row: DatasetRow) => boolean) => rows.filter(test).length;
  const atLeast = (label: string, value: number, min: number) => {
    if (value < min) errors.push(`${label}: ${value}, at least ${min} required`);
  };
  atLeast("reports", rows.length, requirements.minRows);
  atLeast("gold reports", count((r) => r.gold), requirements.minGold);
  atLeast("reports with screenshots", count((r) => r.images.length > 0), requirements.minWithImages);
  atLeast("screenshots with PII", count((r) => r.tags?.includes("pii") ?? false), requirements.minPii);
  atLeast("screenshots with prompt injection", count((r) => r.tags?.includes("injection") ?? false), requirements.minInjection);

  const shares = {
    es: count((r) => r.language === "es"),
    en: count((r) => r.language === "en"),
    ptFr: count((r) => r.language === "pt" || r.language === "fr"),
  };
  for (const [name, expected] of Object.entries(requirements.languages) as [keyof typeof shares, number][]) {
    const share = rows.length === 0 ? 0 : shares[name] / rows.length;
    if (Math.abs(share - expected) > 0.05) {
      errors.push(`language ${name}: ${(share * 100).toFixed(1)}%, expected about ${expected * 100}%`);
    }
  }
  return { rows, errors };
}
