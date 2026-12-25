import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { composeAnalyzer, kubernetesAnalyzer } from "./analyzers/containers";
import { codeownersAnalyzer, migrationsAnalyzer, openApiAnalyzer } from "./analyzers/contracts";
import { goAnalyzer, mavenAnalyzer, packageJsonAnalyzer, pythonAnalyzer } from "./analyzers/manifests";
import { listFiles } from "./files";
import { onboard } from "./index";
import { mergeFragments } from "./merge";
import { matchesDir, ownersFor } from "./owners";

const temporary: string[] = [];
afterAll(() => temporary.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "antibug-repo-"));
  temporary.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("analyzers", () => {
  it("docker-compose: services, images and dependencies with their line", async () => {
    const root = repo({
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n  api:\n    build: .\n    depends_on: [db]\n",
    });
    const { services } = await composeAnalyzer.analyze(root);
    expect(services[0]).toMatchObject({ provides: "postgres", layer: { value: "database", source: "docker-compose.yml:3" } });
    expect(services[1]!.dependsOn).toEqual([{ value: "db", source: "docker-compose.yml:6", confidence: 0.95 }]);
  });

  it("kubernetes: workloads of a multi-document manifest", async () => {
    const manifest = [
      "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: cache\nspec:\n  template:\n    spec:\n      containers:\n        - image: redis:7\n",
      "apiVersion: v1\nkind: Service\nmetadata:\n  name: ignored\n",
    ].join("---\n");
    const root = repo({ "k8s/app.yaml": manifest });
    expect(await kubernetesAnalyzer.detect(root)).toBe(true);
    const { services } = await kubernetesAnalyzer.analyze(root);
    expect(services.map((s) => s.id.value)).toEqual(["cache"]);
    expect(services[0]).toMatchObject({ provides: "redis", id: { source: "k8s/app.yaml:4" } });
  });

  it("package.json: layer, backing services and commands; libraries are not services", async () => {
    const root = repo({
      "package.json": '{ "name": "shop", "workspaces": ["apps/*"] }',
      "apps/web/package.json": '{ "name": "@acme/web", "scripts": { "dev": "vite", "test": "vitest" }, "dependencies": { "react": "19" } }',
      "apps/api/package.json": '{\n "name": "api",\n "scripts": { "start": "node ." },\n "dependencies": { "express": "5",\n "pg": "8" }\n}',
      "libs/util/package.json": '{ "name": "util", "scripts": { "test": "vitest" } }',
    });
    const fragment = await packageJsonAnalyzer.analyze(root);
    expect(fragment.project?.name?.value).toBe("shop");
    expect(fragment.services.map((s) => [s.id.value, s.layer?.value])).toEqual([
      ["api", "backend"],
      ["web", "frontend"],
    ]);
    expect(fragment.services[0]!.needs).toEqual([{ value: "postgres", source: "apps/api/package.json:5", confidence: 0.7 }]);
    expect(fragment.services[1]!.testCommand?.value).toBe("npm test");
  });

  it("python: requirements.txt and pyproject.toml", async () => {
    const root = repo({
      "billing/requirements.txt": "fastapi==0.115\npsycopg2-binary>=2\n",
      "jobs/pyproject.toml": '[project]\nname = "mailer"\ndependencies = [\n  "celery>=5",\n  "redis",\n]\n',
    });
    const { services } = await pythonAnalyzer.analyze(root);
    expect(services.map((s) => [s.id.value, s.needs?.map((n) => n.value)])).toEqual([
      ["billing", ["postgres"]],
      ["mailer", ["redis"]],
    ]);
  });

  it("go.mod and pom.xml", async () => {
    const root = repo({
      "gateway/go.mod": "module github.com/acme/gateway\n\nrequire (\n\tgithub.com/go-chi/chi/v5 v5.1.0\n\tgithub.com/jackc/pgx/v5 v5.7.0\n)\n",
      "orders/pom.xml":
        "<project>\n<parent><artifactId>spring-boot-starter-parent</artifactId></parent>\n<artifactId>orders</artifactId>\n<dependencies>\n<dependency><artifactId>spring-boot-starter-web</artifactId></dependency>\n<dependency><artifactId>postgresql</artifactId></dependency>\n</dependencies>\n</project>\n",
    });
    const go = (await goAnalyzer.analyze(root)).services[0]!;
    expect(go).toMatchObject({ id: { value: "gateway", source: "gateway/go.mod:1" }, layer: { value: "backend" } });
    expect(go.needs?.[0]?.value).toBe("postgres");
    const java = (await mavenAnalyzer.analyze(root)).services[0]!;
    expect(java).toMatchObject({ id: { value: "orders", source: "orders/pom.xml:3" }, layer: { value: "backend" } });
    expect(java.needs?.[0]?.value).toBe("postgres");
  });

  it("openapi, migrations and CODEOWNERS", async () => {
    const root = repo({
      "api/openapi.json": '{ "openapi": "3.0.0", "paths": { "/a": { "get": {} } } }',
      "api/prisma/schema.prisma": 'datasource db { provider = "postgresql" }',
      ".github/CODEOWNERS": "# teams\n* @acme/all\n/api/ @acme/api someone@example.com # backend\n",
    });
    expect((await openApiAnalyzer.analyze(root)).apis?.[0]?.description.value).toBe("HTTP API: GET /a");
    expect((await migrationsAnalyzer.analyze(root)).migrations).toEqual([
      { dir: "api/prisma/", source: "api/prisma/schema.prisma:1", engine: "postgres" },
    ]);
    expect((await codeownersAnalyzer.analyze(root)).ownerRules?.[1]).toEqual({
      pattern: "/api/",
      owners: ["@acme/api"],
      source: ".github/CODEOWNERS:3",
    });
  });

  it("never reads dependency folders", async () => {
    const root = repo({ "node_modules/x/package.json": "{}", "src/a.ts": "" });
    expect(await listFiles(root)).toEqual(["src/a.ts"]);
  });
});

describe("merge", () => {
  const fact = <T>(value: T, confidence: number, source = "f:1") => ({ value, source, confidence });

  it("keeps the most reliable value and drops the weakest edge of a cycle", () => {
    const { services } = mergeFragments([
      { services: [{ id: fact("a", 0.9), layer: fact("backend" as const, 0.3), dependsOn: [fact("b", 0.95)] }] },
      { services: [{ id: fact("a", 0.5), layer: fact("frontend" as const, 0.8) }] },
      { services: [{ id: fact("b", 0.9), dependsOn: [fact("a", 0.4), fact("ghost", 1)] }] },
    ]);
    expect(services[0]).toMatchObject({ layer: { value: "frontend" }, dependsOn: { value: ["b"] } });
    expect(services[1]!.dependsOn).toBeUndefined();
  });

  it("CODEOWNERS patterns", () => {
    expect(matchesDir("/apps/web/", "apps/web/")).toBe(true);
    expect(matchesDir("apps/*", "apps/web/")).toBe(true);
    expect(matchesDir("web/", "apps/web/")).toBe(true);
    expect(matchesDir("/web/", "apps/web/")).toBe(false);
    const rules = [{ pattern: "*", owners: ["@all"], source: "C:1" }];
    expect(ownersFor(rules, "x/")?.confidence).toBe(0.3);
  });
});

describe("demo-shop discovery", () => {
  const demo = fileURLToPath(new URL("../../../examples/demo-shop", import.meta.url));

  it("matches the reviewed snapshot", async () => {
    const { draft } = await onboard(demo, { repoFullName: "demo/demo-shop" });
    expect(draft).toMatchSnapshot();
  });

  it("takes the repository name from the git remote, without credentials", async () => {
    const root = repo({
      "docker-compose.yml": "services:\n  db:\n    image: postgres\n",
      ".git/config": '[remote "origin"]\n\turl = https://user:secret@github.com/acme/shop.git\n',
    });
    const { draft } = await onboard(root);
    expect(draft).toContain("fullName: acme/shop");
    expect(draft).not.toContain("secret");
  });
});
