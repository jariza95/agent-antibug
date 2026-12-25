import { ServiceGraph } from "./graph";
import type { SystemProfile } from "./schema";

/** Text summary of the profile: services, criticality and dependency tree (R13.9). */
export function describeProfile(profile: SystemProfile): string {
  const graph = new ServiceGraph(profile.services);
  const byId = new Map(profile.services.map((s) => [s.id, s]));
  const width = Math.max(...profile.services.map((s) => s.id.length));
  const approval = profile.approved
    ? `approved by ${profile.approved.by} on ${profile.approved.at}`
    : "not approved";

  const table = profile.services.map((s) =>
    [
      s.id.padEnd(width),
      s.layer.padEnd(14),
      `criticality ${s.criticality}`,
      `dependents ${graph.dependents(s.id).length}`,
      s.owners.join(" "),
    ].join("  "),
  );

  const shown = new Set<string>();
  const tree: string[] = [];
  function walk(id: string, prefix: string, branch: string, childPrefix: string) {
    const deps = graph.dependencies(id);
    // A subtree that was already printed is not repeated.
    const repeated = shown.has(id) && deps.length > 0;
    tree.push(`${prefix}${branch}${id} [${byId.get(id)!.criticality}]${repeated ? " (see above)" : ""}`);
    if (repeated) return;
    shown.add(id);
    deps.forEach((dep, i) => {
      const last = i === deps.length - 1;
      walk(dep, prefix + childPrefix, last ? "└─ " : "├─ ", last ? "   " : "│  ");
    });
  }
  for (const root of graph.roots()) walk(root, "", "", "");

  const flows = profile.criticalFlows.map((f) => `${f.name} [${f.criticality}]: ${f.services.join(", ")}`);

  return [
    `${profile.project.name} (${profile.services.length} services, profile ${approval})`,
    "",
    "Services (criticality 1 to 5)",
    ...table.map((line) => `  ${line}`),
    "",
    "Dependencies (each service depends on the ones nested under it)",
    ...tree.map((line) => `  ${line}`),
    ...(flows.length ? ["", "Critical flows", ...flows.map((line) => `  ${line}`)] : []),
    "",
  ].join("\n");
}
