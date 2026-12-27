import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { FakeDecisionEngine } from "@antibug/decider";
import { addClassifyCommand } from "./classify";

const at = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const profile = at("examples/demo-shop/system-profile.yaml");

async function classify(args: string[], engine = new FakeDecisionEngine()) {
  let out = "";
  let err = "";
  const program = new Command().exitOverride().configureOutput({ writeErr: (t) => (err += t) });
  addClassifyCommand(program, { out: (t) => (out += t), err: (t) => (err += t) }, engine);
  const code = await program.parseAsync(["node", "x", "classify", ...args]).then(
    () => 0,
    (e: { exitCode?: number }) => e.exitCode ?? 1,
  );
  return { out, err, code, engine };
}

describe("classify", () => {
  it("sends the report and the images, and prints every answer", async () => {
    const result = await classify(["Checkout returns 500", "--profile", profile, "--image", at("eval/images/es-031.png")]);
    expect(result.code).toBe(0);
    expect(result.engine.requests[0]).toMatchObject({
      state: { user_report: { symptom: "Checkout returns 500" } },
      images: [{ mime: "image/png" }],
    });
    for (const id of ["layer", "service", "severity", "frustration", "complete", "blocked"]) {
      expect(result.out).toContain(id);
    }
  });

  it("rejects a file that is not an image, whatever its name", async () => {
    const result = await classify(["x", "--profile", profile, "--image", profile]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("was rejected: not a PNG, JPEG or WebP image");
    expect(result.engine.requests).toHaveLength(0);
  });
});
