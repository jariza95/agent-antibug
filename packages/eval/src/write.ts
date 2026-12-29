/** Puts the suggested values in the profile, keeping its comments (R16.3, `--write`). */
import { isMap, parseDocument } from "yaml";
import type { DeciderInput } from "./run";

export interface ProfileChanges {
  complete?: number;
  aiFixConfidence?: number;
  deciderInput?: DeciderInput;
}

/** Returns the new YAML. The profile has to be approved again afterwards. */
export function applyChanges(source: string, changes: ProfileChanges): string {
  const doc = parseDocument(source);
  const set = (section: string, key: string, value: unknown) => {
    if (!isMap(doc.get(section))) doc.set(section, doc.createNode({}));
    doc.setIn([section, key], value);
  };
  if (changes.complete !== undefined) set("thresholds", "complete", changes.complete);
  if (changes.aiFixConfidence !== undefined) set("thresholds", "aiFixConfidence", changes.aiFixConfidence);
  if (changes.deciderInput !== undefined) set("decider", "input", changes.deciderInput);
  return doc.toString({ lineWidth: 0 });
}
