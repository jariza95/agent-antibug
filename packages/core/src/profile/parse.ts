import { LineCounter, Scalar, isMap, isNode, isScalar, parseDocument, visit, type Document, type YAMLMap } from "yaml";
import { SystemProfileSchema, type SystemProfile } from "./schema";

export interface ProfileError {
  /** Path inside the YAML, e.g. `services[2].criticality`. Empty for the root. */
  path: string;
  line: number;
  column: number;
  message: string;
}

export type ProfileResult = { ok: true; profile: SystemProfile } | { ok: false; errors: ProfileError[] };

export interface ProfileDocument {
  doc: Document;
  lines: LineCounter;
  /** The document as plain data, with `Inferred` wrappers removed. */
  data: unknown;
}

export function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)),
    "",
  );
}

/** Position of the node at `path`; if it does not exist (a key is missing), that of the closest ancestor. */
function locate(doc: Document, lines: LineCounter, path: readonly PropertyKey[]) {
  for (let length = path.length; length >= 0; length--) {
    const parent = length === 0 ? doc.contents : doc.getIn(path.slice(0, length - 1), true);
    const key = path[length - 1];
    let offset: number | undefined;
    // For a key of a map, point at the line of the key, not of its value.
    if (length > 0 && isMap(parent)) {
      const pair = parent.items.find((item) => isScalar(item.key) && item.key.value === key);
      offset = isScalar(pair?.key) ? pair.key.range?.[0] : undefined;
    }
    if (offset === undefined) {
      const node = length === 0 ? doc.contents : doc.getIn(path.slice(0, length), true);
      offset = (node as { range?: [number, number, number] } | null | undefined)?.range?.[0];
    }
    if (offset !== undefined) {
      const { line, col } = lines.linePos(offset);
      return { line, column: col };
    }
  }
  return { line: 1, column: 1 };
}

const INFERRED_KEYS = new Set(["value", "source", "confidence"]);

/** `{ value, source, confidence }`, as written by the onboarding draft (design.md §5.2). */
function isInferred(node: YAMLMap): boolean {
  const keys = node.items.map((item) => (isScalar(item.key) ? String(item.key.value) : ""));
  // `value` alone is not enough: a free-form map (such as Sentry tags) may use that key.
  return keys.length > 1 && keys.includes("value") && keys.every((key) => INFERRED_KEYS.has(key));
}

/** Replaces every `Inferred` wrapper with its value, keeping node positions and comments. */
function unwrapInferred(doc: Document): void {
  visit(doc, {
    Map(_key, node) {
      if (!isInferred(node)) return undefined;
      const value: unknown = node.get("value", true);
      const replacement = isNode(value) ? value : new Scalar(null);
      replacement.commentBefore ??= node.commentBefore ?? null;
      return replacement;
    },
  });
}

/** Parses the YAML of a profile or a draft. Does not check the schema. */
export function readProfileDocument(source: string): ProfileDocument | { errors: ProfileError[] } {
  const lines = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  if (doc.errors.length > 0) {
    return {
      errors: doc.errors.map((error) => {
        const { line, col } = lines.linePos(error.pos[0]);
        return { path: "", line, column: col, message: `invalid YAML: ${error.message}` };
      }),
    };
  }
  try {
    unwrapInferred(doc);
    return { doc, lines, data: doc.toJS() as unknown };
  } catch (error) {
    // For example, an alias without an anchor or an excessive alias expansion.
    return { errors: [{ path: "", line: 1, column: 1, message: `invalid YAML: ${(error as Error).message}` }] };
  }
}

function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>((node, key) => (node as Record<PropertyKey, unknown> | null | undefined)?.[key], data);
}

export function validateDocument({ doc, lines, data }: ProfileDocument): ProfileResult {
  const parsed = SystemProfileSchema.safeParse(data);
  if (parsed.success) return { ok: true, profile: parsed.data };

  const errors = parsed.error.issues.flatMap((issue): ProfileError[] => {
    const at = (path: readonly PropertyKey[], message: string) => ({
      path: formatPath(path),
      ...locate(doc, lines, path),
      message,
    });
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => at([...issue.path, key], "unknown key"));
    }
    const value = valueAt(data, issue.path);
    const empty = value === null || value === undefined || (Array.isArray(value) && value.length === 0);
    return [at(issue.path, empty && issue.code !== "custom" ? "required field is empty" : issue.message)];
  });
  return { ok: false, errors: errors.sort((a, b) => a.line - b.line || a.column - b.column) };
}

/** Validates the text of a `system-profile.yaml`. Does not read files. */
export function parseProfile(source: string): ProfileResult {
  const read = readProfileDocument(source);
  return "errors" in read ? { ok: false, errors: read.errors } : validateDocument(read);
}
