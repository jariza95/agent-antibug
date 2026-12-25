import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { buildProgram } from "./program";

function run(args: string[]) {
  let out = "";
  let err = "";
  const program = buildProgram({
    out: (t) => (out += t),
    err: (t) => (err += t),
  });
  return program.parseAsync(["node", "agent-antibug", ...args]).then(
    () => ({ out, err, code: 0 }),
    (e: { exitCode?: number }) => ({ out, err, code: e.exitCode ?? 1 }),
  );
}

describe("cli", () => {
  it("`version` prints name and version", async () => {
    const r = await run(["version"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^agent-antibug \d+\.\d+\.\d+/);
  });

  it("an unknown command fails", async () => {
    const r = await run(["no-such-command"]);
    expect(r.code).not.toBe(0);
  });
});

describe("cli profile", () => {
  const demo = fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "antibug-cli-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("`validate` accepts the demo-shop profile", async () => {
    const r = await run(["profile", "validate", demo]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("valid (8 services, not approved)");
  });

  it("`validate` fails with YAML path and line", async () => {
    const file = join(dir, "bad.yaml");
    writeFileSync(file, "version: 2\nservices: []\n");
    const r = await run(["profile", "validate", file]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${file}:1:1  version:`);
    expect(r.err).toContain(`${file}:2:1  services:`);
  });

  it("reports a file that does not exist", async () => {
    const r = await run(["profile", "show", join(dir, "missing.yaml")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not exist");
  });

  it("`show` displays the graph", async () => {
    const r = await run(["profile", "show", demo]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("checkout-api [5]");
  });
});
