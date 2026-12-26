/** A rough estimate: about four characters per token in English JSON. */
export function estimateTokens(state: unknown): number {
  return Math.ceil((typeof state === "string" ? state : JSON.stringify(state)).length / 4);
}

type Json = Record<string, unknown>;

const without = (object: Json, key: string): Json => {
  const { [key]: _removed, ...rest } = object;
  return rest;
};

/**
 * Drops the least informative parts until the state fits (design.md §6.3): first
 * `observability`, then `screenshot_analysis`, then `steps`, then the full `text` (the extracted
 * fields remain). A plain string is cut.
 */
export function trimState(state: string | Json, maxTokens: number): string | Json {
  if (estimateTokens(state) <= maxTokens) return state;
  if (typeof state === "string") return state.slice(0, maxTokens * 4);

  const drops: ((s: Json) => Json)[] = [
    (s) => without(s, "observability"),
    (s) => dropFromReport(s, "screenshot_analysis"),
    (s) => dropFromReport(s, "steps"),
    (s) => dropFromReport(s, "text"),
  ];
  let trimmed = state;
  for (const drop of drops) {
    trimmed = drop(trimmed);
    if (estimateTokens(trimmed) <= maxTokens) break;
  }
  return trimmed;
}

function dropFromReport(state: Json, key: string): Json {
  const report = state["user_report"];
  if (report === null || typeof report !== "object") return state;
  return { ...state, user_report: without(report as Json, key) };
}
