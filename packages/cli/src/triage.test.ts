import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { FakeDecisionEngine } from "@antibug/decider";
import { PiiUnavailableError, type PiiScrubber } from "@antibug/integrations";
import { FakeLlm } from "../../pipeline/src/testing";
import { addTriageCommand } from "./triage";

const profile = fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url));

async function triage(pii: PiiScrubber, extra: string[] = []) {
  let out = "";
  let err = "";
  const program = new Command().exitOverride().configureOutput({ writeErr: (t) => (err += t) });
  const model = new FakeLlm(({ system }) =>
    system.startsWith("Identify")
      ? { language: "es" }
      : system.startsWith("Translate")
        ? "The pay button does nothing"
        : {
            symptom: "The pay button does nothing",
            expected: null,
            actual: null,
            steps: [],
            environment: { browser: null, os: null, device: null, appVersion: null },
            errorMessages: [],
          },
  );
  const vision = () =>
    new FakeLlm(() => ({ description: "A checkout page", visibleText: "", errorMessages: ["Error 500"], uiLocation: null }));
  addTriageCommand(
    program,
    { out: (t) => (out += t), err: (t) => (err += t) },
    { model, decider: new FakeDecisionEngine(), pii, vision, redact: async (data: Uint8Array) => Buffer.from(data) },
  );
  const code = await program
    .parseAsync(["node", "x", "triage", "El botón de pagar no hace nada", "--profile", profile, ...extra])
    .then(() => 0, (e: { exitCode?: number }) => e.exitCode ?? 1);
  return { out, err, code };
}

describe("triage", () => {
  it("prints an English result that keeps the original text", async () => {
    const result = await triage({ anonymize: async (text) => ({ text, entities: [] }) });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      language: "es",
      originalText: "El botón de pagar no hace nada",
      textEn: "The pay button does nothing",
      extraction: { symptom: "The pay button does nothing" },
      classification: { layer: { value: "unknown" } },
      urgency: { priority: "P4", explanation: expect.stringMatching(/^P4 \(score /) },
      flags: [],
    });
  });

  it("reads screenshots and reports the files it refuses", async () => {
    const image = fileURLToPath(new URL("../../../eval/images/es-031.png", import.meta.url));
    const result = await triage({ anonymize: async (text) => ({ text, entities: [] }) }, ["--image", image, "--image", profile]);
    expect(result.code).toBe(0);
    expect(result.err).toContain("was rejected: not a PNG, JPEG or WebP image");
    expect(JSON.parse(result.out).attachments).toMatchObject([
      { status: "accepted", mime: "image/png", vision: { errorMessages: ["Error 500"] } },
      { status: "rejected_type" },
    ]);
  });

  it("fails if Presidio is unavailable", async () => {
    const result = await triage({
      anonymize: async () => {
        throw new PiiUnavailableError("down");
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("nothing was sent");
  });
});
