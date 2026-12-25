/** OpenAPI specifications, database migrations and `CODEOWNERS`. */
import { parseDocument } from "yaml";
import { dirOf, findFiles, lineOf, readText } from "../files";
import type { Capability, OwnerRule, ProfileAnalyzer, ProfileFragment } from "../types";

const OPENAPI = /(^|\/)(openapi|swagger)[\w.-]*\.(ya?ml|json)$/i;
const METHODS = ["get", "post", "put", "patch", "delete"];
const MAX_ENDPOINTS = 10;

export const openApiAnalyzer: ProfileAnalyzer = {
  id: "openapi",
  detect: async (repoRoot) => (await findFiles(repoRoot, OPENAPI)).length > 0,
  async analyze(repoRoot) {
    const apis: NonNullable<ProfileFragment["apis"]> = [];
    for (const path of await findFiles(repoRoot, OPENAPI)) {
      const text = await readText(repoRoot, path);
      if (text === null) continue;
      const doc = parseDocument(text, { prettyErrors: false });
      if (doc.errors.length > 0) continue;
      const spec = doc.toJS() as { paths?: Record<string, Record<string, unknown>> } | null;
      const endpoints = Object.entries(spec?.paths ?? {}).flatMap(([route, operations]) =>
        METHODS.filter((method) => operations?.[method]).map((method) => `${method.toUpperCase()} ${route}`),
      );
      if (endpoints.length === 0) continue;
      const rest = endpoints.length - MAX_ENDPOINTS;
      const list = endpoints.slice(0, MAX_ENDPOINTS).join(", ");
      apis.push({
        dir: dirOf(path),
        description: {
          value: `HTTP API: ${list}${rest > 0 ? ` and ${rest} more` : ""}`,
          source: `${path}:${lineOf(text, /^\s*"?paths"?\s*:/)}`,
          confidence: 0.75,
        },
      });
    }
    return { services: [], apis };
  },
};

const MIGRATIONS = /(^|\/)(migrations\/[^/]+\.sql|schema\.prisma|drizzle\.config\.[cm]?[jt]s|alembic\.ini)$/;

function engineOf(text: string): Capability | undefined {
  if (/postgres|serial\b|timestamptz/i.test(text)) return "postgres";
  if (/mysql|AUTO_INCREMENT/i.test(text)) return "mysql";
  return undefined;
}

export const migrationsAnalyzer: ProfileAnalyzer = {
  id: "migrations",
  detect: async (repoRoot) => (await findFiles(repoRoot, MIGRATIONS)).length > 0,
  async analyze(repoRoot) {
    const byDir = new Map<string, NonNullable<ProfileFragment["migrations"]>[number]>();
    for (const path of await findFiles(repoRoot, MIGRATIONS)) {
      const dir = dirOf(path);
      if (byDir.has(dir)) continue;
      const engine = engineOf((await readText(repoRoot, path)) ?? "");
      byDir.set(dir, { dir, source: `${path}:1`, ...(engine ? { engine } : {}) });
    }
    return { services: [], migrations: [...byDir.values()] };
  },
};

const CODEOWNERS = /^(\.github\/|docs\/)?CODEOWNERS$/;

export const codeownersAnalyzer: ProfileAnalyzer = {
  id: "codeowners",
  detect: async (repoRoot) => (await findFiles(repoRoot, CODEOWNERS)).length > 0,
  async analyze(repoRoot) {
    // GitHub uses only the first of `.github/`, the root and `docs/`.
    const found = await findFiles(repoRoot, CODEOWNERS);
    const path = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((p) => found.includes(p));
    if (!path) return { services: [] };
    const ownerRules: OwnerRule[] = ((await readText(repoRoot, path)) ?? "").split("\n").flatMap((line, index) => {
      const [pattern, ...rest] = line.replace(/(^|\s)#.*$/, "").trim().split(/\s+/);
      // E-mail owners are not supported by the profile, which takes users and teams.
      const owners = rest.filter((owner) => owner.startsWith("@"));
      return pattern && owners.length > 0 ? [{ pattern, owners, source: `${path}:${index + 1}` }] : [];
    });
    return { services: [], ownerRules };
  },
};
