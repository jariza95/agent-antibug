import { DirectedGraph } from "graphology";
import { findCycle } from "./cycles";

export interface GraphService {
  id: string;
  dependsOn: readonly string[];
}

/** Dependency graph: an edge `A → B` means "A depends on B". */
export class ServiceGraph {
  private readonly graph = new DirectedGraph();

  /** Throws if there are repeated ids, broken references or cycles (R13.5). */
  constructor(services: readonly GraphService[]) {
    for (const { id } of services) {
      if (this.graph.hasNode(id)) throw new Error(`duplicate service: ${id}`);
      this.graph.addNode(id);
    }
    for (const { id, dependsOn } of services) {
      for (const target of dependsOn) {
        if (!this.graph.hasNode(target)) throw new Error(`${id} depends on ${target}, which does not exist`);
        this.graph.mergeDirectedEdge(id, target);
      }
    }
    const cycle = findCycle(services);
    if (cycle) throw new Error(`dependency cycle: ${cycle.join(" → ")}`);
  }

  dependencies(serviceId: string): string[] {
    this.assertExists(serviceId);
    return this.graph.outNeighbors(serviceId);
  }

  /** Services that depend on `serviceId`, directly or transitively (blast radius). */
  dependents(serviceId: string): string[] {
    this.assertExists(serviceId);
    const seen = new Set<string>();
    const queue = [serviceId];
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      for (const dependent of this.graph.inNeighbors(id)) {
        if (!seen.has(dependent)) {
          seen.add(dependent);
          queue.push(dependent);
        }
      }
    }
    return [...seen];
  }

  /** Services that no other service depends on. */
  roots(): string[] {
    return this.graph.filterNodes((id) => this.graph.inDegree(id) === 0);
  }

  private assertExists(serviceId: string): void {
    if (!this.graph.hasNode(serviceId)) throw new Error(`service ${serviceId} does not exist`);
  }
}
