import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { SERVICES } from "../../../eval/src/dataset";
import { describeProfile } from "./describe";
import { ServiceGraph } from "./graph";
import { parseProfile, type ProfileResult } from "./parse";

const DEMO = readFileSync(new URL("../../../../examples/demo-shop/system-profile.yaml", import.meta.url), "utf8");

function service(id: string, dependsOn: string[] = []) {
  return {
    id,
    name: id,
    description: `service ${id}`,
    layer: "backend",
    criticality: 3,
    dependsOn,
    owners: ["@acme/team"],
    repo: { fullName: "acme/shop", paths: [], defaultBranch: "main" },
    aiFix: { enabled: false },
  };
}

function profile(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    project: { name: "shop", description: "d", dashboardUrl: "http://localhost:8080" },
    approved: null,
    services: [service("web", ["api"]), service("api")],
    ...overrides,
  };
}

function errorsOf(result: ProfileResult): string[] {
  return result.ok ? [] : result.errors.map((e) => `${e.path}: ${e.message}`);
}
const validate = (data: object) => errorsOf(parseProfile(stringify(data)));

describe("profile schema", () => {
  it("accepts the demo-shop profile and uses the same ids as the dataset", () => {
    const result = parseProfile(DEMO);
    expect(errorsOf(result)).toEqual([]);
    if (!result.ok) return;
    expect([...result.profile.services.map((s) => s.id), "unknown"].sort()).toEqual([...SERVICES].sort());
  });

  it("fills in the defaults from the design", () => {
    const result = parseProfile(stringify(profile()));
    if (!result.ok) throw new Error(errorsOf(result).join("\n"));
    expect(result.profile.urgency.weights.severity).toBe(25);
    expect(result.profile.thresholds.aiFixConfidence).toBe(0.85);
    expect(result.profile.retention.days).toBe(180);
    expect(result.profile.criticalFlows).toEqual([]);
  });

  it("does not send screenshots to external models unless the profile allows it", () => {
    const result = parseProfile(stringify(profile()));
    expect(result.ok && result.profile.images.allowExternalLlm).toBe(false);
  });

  it("rejects cycles", () => {
    const cycle = [service("a", ["b"]), service("b", ["c"]), service("c", ["a"])];
    expect(validate(profile({ services: cycle }))).toEqual(["services[0].dependsOn: dependency cycle: a → b → c → a"]);
    expect(validate(profile({ services: [service("a", ["a"])] }))[0]).toContain("a → a");
  });

  it("rejects dependencies and flows that point to non-existent services", () => {
    const flows = [{ id: "buy", name: "Buy", criticality: 5, services: ["api", "ghost"] }];
    expect(validate(profile({ services: [service("api", ["nope"])], criticalFlows: flows }))).toEqual([
      "services[0].dependsOn[0]: service nope does not exist",
      "criticalFlows[0].services[1]: service ghost does not exist",
    ]);
  });

  it("rejects duplicate ids and the reserved id", () => {
    expect(validate(profile({ services: [service("api"), service("api")] }))[0]).toContain("duplicate service: api");
    expect(validate(profile({ services: [service("unknown")] }))[0]).toContain("reserved");
  });

  it("requires criticality and owners", () => {
    const { criticality: _c, ...noCriticality } = service("api");
    expect(validate(profile({ services: [noCriticality] }))[0]).toMatch(/^services\[0\]\.criticality:/);
    expect(validate(profile({ services: [{ ...service("api"), criticality: null }] }))).toHaveLength(1);
    expect(validate(profile({ services: [{ ...service("api"), criticality: 6 }] }))).toHaveLength(1);
    expect(validate(profile({ services: [{ ...service("api"), owners: [] }] }))[0]).toMatch(/owners/);
  });

  it("rejects out-of-range thresholds and negative weights", () => {
    expect(validate(profile({ thresholds: { complete: 1.2 } }))[0]).toMatch(/^thresholds\.complete:/);
    expect(validate(profile({ dedup: { minSimilarity: -0.1 } }))[0]).toMatch(/^dedup\.minSimilarity:/);
    expect(validate(profile({ urgency: { weights: { reports: -1 } } }))).toContainEqual(expect.stringMatching(/^urgency\.weights\.reports:/));
  });

  it("requires strictly decreasing cutoffs", () => {
    expect(validate(profile({ urgency: { cutoffs: { P1: 75 } } }))[0]).toContain("P1 must be lower than P0");
    expect(validate(profile({ urgency: { cutoffs: { P3: 40 } } }))[0]).toContain("P3 must be lower than P2");
  });

  it("limits frustration to 5% of the positive weights", () => {
    expect(validate(profile({ urgency: { weights: { frustration: 6 } } }))[0]).toContain("5%");
    // The workaround weight subtracts and does not count towards the total.
    expect(validate(profile({ urgency: { weights: { frustration: 6, workaround: 100 } } }))[0]).toContain("5%");
  });

  it("only allows custom rules towards human or page", () => {
    const rule = { id: "vip", when: { services: ["api"] }, route: "ai_fix" };
    expect(validate(profile({ routing: { extraRules: [rule] } }))[0]).toMatch(/route/);
    expect(validate(profile({ routing: { extraRules: [{ ...rule, route: "human" }] } }))).toEqual([]);
  });
});

describe("errors with path and line", () => {
  const lineOf = (text: string) => DEMO.split(/\r?\n/).findIndex((l) => l.includes(text)) + 1;

  function firstError(source: string) {
    const result = parseProfile(source);
    if (result.ok) throw new Error("expected an error");
    return result.errors[0]!;
  }

  it("points to the line of the invalid value", () => {
    const error = firstError(DEMO.replace("criticality: 4", "criticality: 9"));
    expect(error.path).toBe("services[0].criticality");
    expect(error.line).toBe(lineOf("criticality: 4"));
  });

  it("points to the unknown key", () => {
    const error = firstError(DEMO.replace("  complete: 0.2", "  complet: 0.2"));
    expect(error).toMatchObject({ path: "thresholds.complet", line: lineOf("  complete: 0.2"), message: "unknown key" });
  });

  it("points to the containing object for a missing key", () => {
    const error = firstError(DEMO.replace("    name: Catalog API\n", "").replace("    name: Catalog API\r\n", ""));
    expect(error.path).toBe("services[2].name");
    expect(error.line).toBeGreaterThanOrEqual(lineOf("- id: catalog-api") - 1);
    expect(error.line).toBeLessThanOrEqual(lineOf("- id: catalog-api") + 1);
  });

  it("reports YAML syntax errors", () => {
    const error = firstError("version: 1\nproject: [unclosed\n");
    expect(error.message).toContain("invalid YAML");
    expect(error.line).toBeGreaterThan(1);
  });
});

describe("ServiceGraph", () => {
  const demo = parseProfile(DEMO);
  if (!demo.ok) throw new Error("invalid demo-shop profile");
  const graph = new ServiceGraph(demo.profile.services);

  it("computes transitive dependents", () => {
    expect(graph.dependents("orders-db").sort()).toEqual(
      ["auth-api", "catalog-api", "checkout-api", "order-worker", "storefront-web"].sort(),
    );
    expect(graph.dependents("storefront-web")).toEqual([]);
    expect(graph.dependents("queue").sort()).toEqual(["checkout-api", "order-worker", "storefront-web"]);
  });

  it("fails on cycles, broken references and unknown ids", () => {
    expect(() => new ServiceGraph([service("a", ["b"]), service("b", ["a"])])).toThrow("cycle");
    expect(() => new ServiceGraph([service("a", ["z"])])).toThrow("does not exist");
    expect(() => graph.dependents("ghost")).toThrow("does not exist");
  });

  it("describeProfile prints services and tree", () => {
    const text = describeProfile(demo.profile);
    expect(text).toContain("8 services, profile not approved");
    expect(text).toContain("storefront-web [4]");
    expect(text).toContain("└─ ");
    expect(text).toContain("Purchase [5]");
  });
});
