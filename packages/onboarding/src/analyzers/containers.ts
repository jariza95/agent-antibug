/** Docker Compose files and Kubernetes manifests. */
import { LineCounter, isMap, isScalar, parseAllDocuments, type Document } from "yaml";
import { findFiles, kebab, readText } from "../files";
import { classifyImage } from "../images";
import type { ProfileAnalyzer, ServiceFragment } from "../types";

const COMPOSE = /(^|\/)(docker-compose[\w.-]*|compose)\.ya?ml$/;
const YAML_FILE = /\.ya?ml$/;
const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet"]);

interface Parsed {
  path: string;
  docs: Document[];
  lines: LineCounter;
}

/** Files with syntax errors (for example Helm templates) are skipped. */
async function parseYaml(repoRoot: string, path: string): Promise<Parsed | null> {
  const text = await readText(repoRoot, path);
  if (text === null) return null;
  const lines = new LineCounter();
  const parsed = parseAllDocuments(text, { lineCounter: lines, prettyErrors: false });
  const docs = (Array.isArray(parsed) ? parsed : []).filter((doc) => doc.errors.length === 0);
  return docs.length > 0 ? { path, docs, lines } : null;
}

function sourceAt({ path, lines }: Parsed, doc: Document, keys: (string | number)[]): string {
  const parent = keys.length === 1 ? doc.contents : doc.getIn(keys.slice(0, -1), true);
  const pair = isMap(parent)
    ? parent.items.find((item) => isScalar(item.key) && item.key.value === keys[keys.length - 1])
    : undefined;
  const offset = isScalar(pair?.key) ? pair.key.range?.[0] : undefined;
  return offset === undefined ? path : `${path}:${lines.linePos(offset).line}`;
}

function withImage(fragment: ServiceFragment, image: string, source: string): ServiceFragment {
  const kind = classifyImage(image);
  if (!kind) return fragment;
  return {
    ...fragment,
    layer: { value: kind.layer, source, confidence: 0.9 },
    description: { value: `${kind.label} (image ${image})`, source, confidence: 0.6 },
    ...(kind.provides ? { provides: kind.provides } : {}),
  };
}

export const composeAnalyzer: ProfileAnalyzer = {
  id: "docker-compose",
  detect: async (repoRoot) => (await findFiles(repoRoot, COMPOSE)).length > 0,
  async analyze(repoRoot) {
    const services: ServiceFragment[] = [];
    for (const path of await findFiles(repoRoot, COMPOSE)) {
      const parsed = await parseYaml(repoRoot, path);
      const doc = parsed?.docs[0];
      if (!parsed || !doc) continue;
      const declared = (doc.toJS() as { services?: Record<string, unknown> } | null)?.services ?? {};
      for (const [name, raw] of Object.entries(declared)) {
        const service = (raw ?? {}) as { image?: unknown; build?: unknown; depends_on?: unknown };
        const source = sourceAt(parsed, doc, ["services", name]);
        let fragment: ServiceFragment = { id: { value: kebab(name), source, confidence: 0.9 } };

        const depends = Array.isArray(service.depends_on)
          ? service.depends_on
          : Object.keys((service.depends_on ?? {}) as object);
        if (depends.length > 0) {
          const at = sourceAt(parsed, doc, ["services", name, "depends_on"]);
          fragment.dependsOn = depends.map((dep) => ({ value: kebab(String(dep)), source: at, confidence: 0.95 }));
        }
        // With `build`, the image name is only a local tag and says nothing about the technology.
        if (service.build === undefined && typeof service.image === "string") {
          fragment = withImage(fragment, service.image, sourceAt(parsed, doc, ["services", name, "image"]));
        } else if (service.build !== undefined) {
          fragment.layer = { value: "backend", source, confidence: 0.3 };
        }
        services.push(fragment);
      }
    }
    return { services };
  },
};

export const kubernetesAnalyzer: ProfileAnalyzer = {
  id: "kubernetes",
  async detect(repoRoot) {
    for (const path of await findFiles(repoRoot, YAML_FILE)) {
      if (/^apiVersion:/m.test((await readText(repoRoot, path)) ?? "")) return true;
    }
    return false;
  },
  async analyze(repoRoot) {
    const services: ServiceFragment[] = [];
    for (const path of await findFiles(repoRoot, YAML_FILE)) {
      if (COMPOSE.test(path)) continue;
      const parsed = await parseYaml(repoRoot, path);
      for (const doc of parsed?.docs ?? []) {
        const manifest = doc.toJS() as {
          kind?: string;
          metadata?: { name?: unknown };
          spec?: { template?: { spec?: { containers?: { image?: unknown }[] } } };
        } | null;
        const name = manifest?.metadata?.name;
        if (!manifest || !WORKLOADS.has(manifest.kind ?? "") || typeof name !== "string") continue;
        const source = sourceAt(parsed!, doc, ["metadata", "name"]);
        const fragment: ServiceFragment = { id: { value: kebab(name), source, confidence: 0.85 } };
        const image = manifest.spec?.template?.spec?.containers?.[0]?.image;
        services.push(typeof image === "string" ? withImage(fragment, image, source) : fragment);
      }
    }
    return { services };
  },
};
