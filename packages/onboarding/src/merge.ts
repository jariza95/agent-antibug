/** Merges the fragments of all analyzers and resolves conflicts by confidence. */
import { findCycle } from "@antibug/core";
import { ownersFor } from "./owners";
import type { Capability, Fact, ProfileFragment, ServiceFragment } from "./types";

export interface DiscoveredService {
  id: Fact<string>;
  name: Fact<string>;
  description: Fact<string>;
  layer?: Fact<NonNullable<ServiceFragment["layer"]>["value"]>;
  dependsOn?: Fact<string[]>;
  owners?: Fact<string[]>;
  paths: Fact<string[]>;
  setupCommand?: Fact<string>;
  testCommand?: Fact<string>;
}

export interface Discovery {
  project: { name?: Fact<string>; description?: Fact<string> };
  services: DiscoveredService[];
}

const best = <T>(a: Fact<T> | undefined, b: Fact<T> | undefined): Fact<T> | undefined =>
  !b || (a && a.confidence >= b.confidence) ? a : b;

function combine(a: ServiceFragment, b: ServiceFragment): ServiceFragment {
  const merged: ServiceFragment = { id: best(a.id, b.id)! };
  for (const key of ["name", "description", "layer", "setupCommand", "testCommand", "image"] as const) {
    const fact = best<unknown>(a[key], b[key]);
    if (fact) Object.assign(merged, { [key]: fact });
  }
  const dir = a.dir ?? b.dir;
  if (dir !== undefined) merged.dir = dir;
  const provides = a.provides ?? b.provides;
  if (provides) merged.provides = provides;
  merged.dependsOn = [...(a.dependsOn ?? []), ...(b.dependsOn ?? [])];
  merged.needs = [...(a.needs ?? []), ...(b.needs ?? [])];
  return merged;
}

/** One entry per dependency, keeping the most reliable source. Unknown ids and self-references are dropped. */
function dependencies(service: ServiceFragment, providers: Map<Capability, string[]>, ids: Set<string>) {
  const found = new Map<string, Fact<string>>();
  const add = (fact: Fact<string>) => {
    if (fact.value !== service.id.value && ids.has(fact.value)) {
      found.set(fact.value, best(found.get(fact.value), fact)!);
    }
  };
  for (const fact of service.dependsOn ?? []) add(fact);
  for (const need of service.needs ?? []) {
    const offering = providers.get(need.value) ?? [];
    // With several candidates there is no way to tell which one is used.
    if (offering.length === 1) add({ ...need, value: offering[0]! });
  }
  return [...found.values()].sort((a, b) => a.value.localeCompare(b.value));
}

function listFact(facts: Fact<string>[]): Fact<string[]> | undefined {
  if (facts.length === 0) return undefined;
  return {
    value: facts.map((f) => f.value),
    source: [...new Set(facts.map((f) => f.source))].join(", "),
    confidence: Math.min(...facts.map((f) => f.confidence)),
  };
}

export function mergeFragments(fragments: readonly ProfileFragment[]): Discovery {
  const byId = new Map<string, ServiceFragment>();
  for (const service of fragments.flatMap((f) => f.services)) {
    const previous = byId.get(service.id.value);
    byId.set(service.id.value, previous ? combine(previous, service) : service);
  }

  // Database schemas belong to the database service; without one, they imply it.
  const migrationDirs = new Map<string, Fact<string[]>>();
  for (const migration of fragments.flatMap((f) => f.migrations ?? [])) {
    const databases = [...byId.values()].filter(
      (s) => s.layer?.value === "database" && (!migration.engine || !s.provides || s.provides === migration.engine),
    );
    let target = databases[0];
    if (!target) {
      target = {
        id: { value: "database", source: migration.source, confidence: 0.6 },
        layer: { value: "database", source: migration.source, confidence: 0.7 },
        ...(migration.engine ? { provides: migration.engine } : {}),
      };
      byId.set("database", target);
    }
    const id = target.id.value;
    const paths = [...(migrationDirs.get(id)?.value ?? []), migration.dir];
    migrationDirs.set(id, { value: paths, source: migration.source, confidence: 0.8 });
  }

  const services = [...byId.values()];
  const ids = new Set(byId.keys());
  const providers = new Map<Capability, string[]>();
  for (const s of services) {
    if (s.provides) providers.set(s.provides, [...(providers.get(s.provides) ?? []), s.id.value]);
  }

  const resolved = new Map(services.map((s) => [s.id.value, dependencies(s, providers, ids)]));
  // A profile cannot have cycles: drop the least reliable edge of each one.
  const asGraph = () => [...resolved].map(([id, deps]) => ({ id, dependsOn: deps.map((d) => d.value) }));
  for (let cycle = findCycle(asGraph()); cycle; cycle = findCycle(asGraph())) {
    const edges = cycle.slice(0, -1).map((from, i) => ({ from, to: resolved.get(from)!.find((d) => d.value === cycle![i + 1])! }));
    const weakest = edges.reduce((a, b) => (a.to.confidence <= b.to.confidence ? a : b));
    resolved.set(weakest.from, resolved.get(weakest.from)!.filter((d) => d !== weakest.to));
  }

  const rules = fragments.flatMap((f) => f.ownerRules ?? []);
  const apis = fragments.flatMap((f) => f.apis ?? []);
  const servers = services.filter((s) => s.layer?.value === "backend" && s.dir !== undefined);

  const discovered = services.map((service): DiscoveredService => {
    const id = service.id.value;
    const dir = service.dir;
    const paths: Fact<string[]> =
      migrationDirs.get(id) ??
      (dir === undefined
        ? { value: [], source: service.id.source, confidence: 0.3 }
        : { value: dir ? [dir] : [], source: service.id.source, confidence: 0.8 });
    // An API spec describes the server in its folder, or the only server below it.
    const api = apis.find((a) => {
      const inside = servers.filter((s) => s.dir!.startsWith(a.dir));
      const owner = inside.find((s) => s.dir === a.dir) ?? (inside.length === 1 ? inside[0] : undefined);
      const express = inside.filter((s) => s.layer!.confidence >= 0.8);
      return (owner ?? (express.length === 1 ? express[0] : undefined))?.id.value === id;
    })?.description;
    const owners = ownersFor(rules, paths.value[0] ?? "");
    const deps = listFact(resolved.get(id) ?? []);
    // A placeholder the team should improve: the Decider uses the description to pick the service.
    const description = best(service.description, api) ?? {
      value: `${service.layer?.value ?? "unclassified"} service${paths.value[0] ? ` in ${paths.value[0]}` : ""}`,
      source: service.id.source,
      confidence: 0.2,
    };

    return {
      id: service.id,
      name: service.name ?? { value: id, source: service.id.source, confidence: 0.5 },
      paths,
      description,
      ...(service.layer ? { layer: service.layer } : {}),
      ...(deps ? { dependsOn: deps } : {}),
      ...(owners ? { owners } : {}),
      ...(service.setupCommand ? { setupCommand: service.setupCommand } : {}),
      ...(service.testCommand ? { testCommand: service.testCommand } : {}),
    };
  });

  const project: Discovery["project"] = {};
  for (const fragment of fragments) {
    const name = best(project.name, fragment.project?.name);
    const description = best(project.description, fragment.project?.description);
    if (name) project.name = name;
    if (description) project.description = description;
  }
  return { project, services: discovered.sort((a, b) => a.id.value.localeCompare(b.id.value)) };
}
