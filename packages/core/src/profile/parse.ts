import { LineCounter, isMap, isScalar, parseDocument, type Document } from "yaml";
import { SystemProfileSchema, type SystemProfile } from "./schema";

export interface ProfileError {
  /** Path inside the YAML, e.g. `services[2].criticality`. Empty for the root. */
  path: string;
  line: number;
  column: number;
  message: string;
}

export type ProfileResult = { ok: true; profile: SystemProfile } | { ok: false; errors: ProfileError[] };

export function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (text, part) => (typeof part === "number" ? `${text}[${part}]` : text ? `${text}.${String(part)}` : String(part)),
    "",
  );
}

/** Position of the node at `path`; if it does not exist (missing key), that of the closest ancestor. */
function locate(doc: Document, lines: LineCounter, path: readonly PropertyKey[]) {
  for (let length = path.length; length >= 0; length--) {
    const parent = length === 0 ? doc.contents : doc.getIn(path.slice(0, length - 1), true);
    const key = path[length - 1];
    let offset: number | undefined;
    // For a map key, point to the line of the key, not of its value.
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

/** Validates the text of a `system-profile.yaml`. Does not read files. */
export function parseProfile(source: string): ProfileResult {
  const lines = new LineCounter();
  const doc = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  if (doc.errors.length > 0) {
    return {
      ok: false,
      errors: doc.errors.map((error) => {
        const { line, col } = lines.linePos(error.pos[0]);
        return { path: "", line, column: col, message: `invalid YAML: ${error.message}` };
      }),
    };
  }

  let data: unknown;
  try {
    data = doc.toJS();
  } catch (error) {
    // For example, an alias without an anchor or an excessive alias expansion.
    return { ok: false, errors: [{ path: "", line: 1, column: 1, message: `invalid YAML: ${(error as Error).message}` }] };
  }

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
    return [at(issue.path, issue.message)];
  });
  return { ok: false, errors: errors.sort((a, b) => a.line - b.line || a.column - b.column) };
}
