/**
 * First `dependsOn` cycle, as a list of ids that starts and ends at the same service.
 * References to non-existent services are ignored: they are reported separately.
 */
export function findCycle(services: readonly { id: string; dependsOn: readonly string[] }[]): string[] | null {
  const deps = new Map(services.map((s) => [s.id, s.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];

  function visit(id: string): string[] | null {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const next of deps.get(id) ?? []) {
      if (!deps.has(next)) continue;
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(id, "done");
    return null;
  }

  for (const { id } of services) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}
