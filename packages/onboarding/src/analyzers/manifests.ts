/** Package manifests: `package.json`, Python, Go and Maven. */
import { baseName, dirOf, findFiles, kebab, lineOf, listFiles, readText } from "../files";
import type { Capability, Fact, ProfileAnalyzer, ProfileFragment, ServiceFragment, ServiceLayer } from "../types";

interface Library {
  match: RegExp;
  layer?: ServiceLayer;
  needs?: Capability;
}

const NODE_LIBRARIES: readonly Library[] = [
  { match: /^(react|vue|svelte|@angular\/core|next|nuxt)$/, layer: "frontend" },
  { match: /^(express|fastify|koa|hono|@nestjs\/core)$/, layer: "backend" },
  { match: /^(pg|postgres|@electric-sql\/pglite)$/, needs: "postgres" },
  { match: /^(mysql|mysql2)$/, needs: "mysql" },
  { match: /^(mongodb|mongoose)$/, needs: "mongodb" },
  { match: /^(redis|ioredis|bullmq)$/, needs: "redis" },
  { match: /^amqplib$/, needs: "rabbitmq" },
  { match: /^kafkajs$/, needs: "kafka" },
];
const PYTHON_LIBRARIES: readonly Library[] = [
  { match: /^(fastapi|flask|django|starlette|celery)$/, layer: "backend" },
  { match: /^(psycopg2?|psycopg2-binary|asyncpg)$/, needs: "postgres" },
  { match: /^(pymysql|mysqlclient)$/, needs: "mysql" },
  { match: /^pymongo$/, needs: "mongodb" },
  { match: /^redis$/, needs: "redis" },
];
const GO_LIBRARIES: readonly Library[] = [
  { match: /gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi/, layer: "backend" },
  { match: /jackc\/pgx|lib\/pq/, needs: "postgres" },
  { match: /go-sql-driver\/mysql/, needs: "mysql" },
  { match: /redis\/go-redis|gomodule\/redigo/, needs: "redis" },
];
const JAVA_LIBRARIES: readonly Library[] = [
  { match: /^spring-boot-starter/, layer: "backend" },
  { match: /^postgresql$/, needs: "postgres" },
  { match: /^mysql-connector/, needs: "mysql" },
  { match: /^spring-boot-starter-data-redis$|^jedis$/, needs: "redis" },
];

/** Layer and backing services suggested by the dependencies of a manifest. */
function fromLibraries(names: string[], libraries: readonly Library[], at: (name: string) => string) {
  let layer: Fact<ServiceLayer> | undefined;
  const needs = new Map<Capability, Fact<Capability>>();
  for (const name of names) {
    for (const library of libraries.filter((l) => l.match.test(name))) {
      // A frontend framework wins: a web app may also list a server for development.
      if (library.layer && (!layer || library.layer === "frontend")) {
        layer = { value: library.layer, source: at(name), confidence: 0.8 };
      }
      if (library.needs && !needs.has(library.needs)) {
        needs.set(library.needs, { value: library.needs, source: at(name), confidence: 0.7 });
      }
    }
  }
  return { layer, needs: [...needs.values()] };
}

function manifestAnalyzer(
  id: string,
  pattern: RegExp,
  read: (repoRoot: string, path: string, text: string) => Promise<ProfileFragment>,
): ProfileAnalyzer {
  return {
    id,
    detect: async (repoRoot) => (await findFiles(repoRoot, pattern)).length > 0,
    async analyze(repoRoot) {
      const merged: ProfileFragment = { services: [] };
      for (const path of await findFiles(repoRoot, pattern)) {
        const text = await readText(repoRoot, path);
        if (text === null) continue;
        const fragment = await read(repoRoot, path, text);
        merged.services.push(...fragment.services);
        if (fragment.project) merged.project = { ...fragment.project, ...merged.project };
      }
      return merged;
    },
  };
}

interface PackageJson {
  name?: string;
  description?: string;
  workspaces?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

async function nodeCommands(repoRoot: string, dir: string, pkg: PackageJson) {
  const files = await listFiles(repoRoot);
  const manager = files.includes("pnpm-lock.yaml") ? "pnpm" : files.includes("yarn.lock") ? "yarn" : "npm";
  const setup = { pnpm: "pnpm install --frozen-lockfile", yarn: "yarn install --frozen-lockfile", npm: "npm ci" }[manager];
  const filtered = manager === "pnpm" && dir !== "" && pkg.name;
  const test = filtered ? `pnpm --filter ${pkg.name} test` : `${manager} test`;
  return { setup, test };
}

export const packageJsonAnalyzer = manifestAnalyzer("package-json", /(^|\/)package\.json$/, async (repoRoot, path, text) => {
  let pkg: PackageJson;
  try {
    pkg = JSON.parse(text) as PackageJson;
  } catch {
    return { services: [] };
  }
  const dir = dirOf(path);
  const at = (needle: string) => `${path}:${lineOf(text, `"${needle}"`)}`;
  const project =
    dir === ""
      ? {
          ...(pkg.name ? { name: { value: kebab(pkg.name), source: at("name"), confidence: 0.8 } } : {}),
          ...(pkg.description ? { description: { value: pkg.description, source: at("description"), confidence: 0.7 } } : {}),
        }
      : undefined;

  // Development dependencies only say what the app is built with (e.g. Vite, not a database).
  const runtime = Object.keys(pkg.dependencies ?? {});
  const { layer, needs } = fromLibraries(runtime, NODE_LIBRARIES, at);
  const files = await listFiles(repoRoot);
  const isWorkspaceRoot = pkg.workspaces !== undefined || files.includes(`${dir}pnpm-workspace.yaml`);
  const startable = pkg.scripts?.["start"] !== undefined || pkg.scripts?.["dev"] !== undefined;
  // Libraries (no way to start them and no server or web framework) are not services.
  if ((isWorkspaceRoot && !layer) || (!startable && !layer)) return { services: [], ...(project ? { project } : {}) };

  const serviceId = kebab(pkg.name ?? baseName(dir));
  if (!serviceId) return { services: [] };
  const commands = await nodeCommands(repoRoot, dir, pkg);
  const service: ServiceFragment = {
    id: { value: serviceId, source: pkg.name ? at("name") : path, confidence: 0.85 },
    dir,
    layer: layer ?? { value: "backend", source: at("start"), confidence: 0.5 },
    needs,
    setupCommand: { value: commands.setup, source: path, confidence: 0.6 },
    ...(pkg.scripts?.["test"] ? { testCommand: { value: commands.test, source: at("test"), confidence: 0.7 } } : {}),
    ...(pkg.description ? { description: { value: pkg.description, source: at("description"), confidence: 0.7 } } : {}),
  };
  return { services: [service], ...(project ? { project } : {}) };
});

function pythonService(path: string, name: string, dependencies: string[], text: string): ProfileFragment {
  const at = (needle: string) => `${path}:${lineOf(text.toLowerCase(), needle)}`;
  const { layer, needs } = fromLibraries(dependencies, PYTHON_LIBRARIES, at);
  if (!layer) return { services: [] };
  return {
    services: [{ id: { value: kebab(name) || "python-app", source: path, confidence: 0.6 }, dir: dirOf(path), layer, needs }],
  };
}

export const pythonAnalyzer = manifestAnalyzer(
  "python",
  /(^|\/)(requirements\.txt|pyproject\.toml)$/,
  async (_repoRoot, path, text) => {
    const dir = dirOf(path);
    const declared = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(text)?.[1];
    const lines = text.split("\n").map((line) => line.trim().toLowerCase());
    const dependencies = lines.flatMap((line) => {
      // `fastapi==1.0` in requirements, `"fastapi>=1.0",` or `fastapi = "^1.0"` in pyproject.
      const match = /^["']?([a-z0-9][a-z0-9_.-]*)/.exec(line);
      return match ? [match[1]!] : [];
    });
    return pythonService(path, declared ?? (baseName(dir) || "python-app"), dependencies, text);
  },
);

export const goAnalyzer = manifestAnalyzer("go", /(^|\/)go\.mod$/, async (_repoRoot, path, text) => {
  const moduleName = /^module\s+(\S+)/m.exec(text)?.[1] ?? "";
  const dependencies = [...text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w]+\/\S+)\s+v/gm)].map((m) => m[1]!);
  const { layer, needs } = fromLibraries(dependencies, GO_LIBRARIES, (name) => `${path}:${lineOf(text, name)}`);
  const name = kebab(moduleName.replace(/\/v\d+$/, "").split("/").pop() ?? "");
  if (!name) return { services: [] };
  return {
    services: [
      {
        id: { value: name, source: `${path}:${lineOf(text, "module ")}`, confidence: 0.7 },
        dir: dirOf(path),
        layer: layer ?? { value: "backend", source: path, confidence: 0.5 },
        needs,
      },
    ],
  };
});

export const mavenAnalyzer = manifestAnalyzer("maven", /(^|\/)pom\.xml$/, async (_repoRoot, path, text) => {
  // The project's own artifactId is the one outside <parent>, <dependencies> and <build>.
  const own = text.replace(/<(parent|dependencies|dependencyManagement|build|profiles)>[\s\S]*?<\/\1>/g, (block) =>
    block.replace(/[^\n]/g, ""),
  );
  const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(own)?.[1];
  if (!artifact || /<packaging>\s*pom\s*<\/packaging>/.test(own)) return { services: [] };
  const dependencies = [...text.matchAll(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/g)].map((m) => m[1]!);
  const { layer, needs } = fromLibraries(dependencies, JAVA_LIBRARIES, (name) => `${path}:${lineOf(text, `>${name}<`)}`);
  return {
    services: [
      {
        id: { value: kebab(artifact), source: `${path}:${lineOf(own, `>${artifact}<`)}`, confidence: 0.8 },
        dir: dirOf(path),
        layer: layer ?? { value: "backend", source: path, confidence: 0.5 },
        needs,
      },
    ],
  };
});
