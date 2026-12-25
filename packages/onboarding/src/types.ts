import type { Layer } from "@antibug/core";

export type ServiceLayer = Exclude<Layer, "unknown" | "server_outage">;

/** A value inferred from the repository, with where it came from (R13.2). */
export interface Fact<T> {
  value: T;
  /** `path:line`, relative to the repository root. */
  source: string;
  /** From 0 to 1. */
  confidence: number;
}

/** A backing technology that one service offers and others need, e.g. `postgres`. */
export type Capability = "postgres" | "mysql" | "mongodb" | "redis" | "rabbitmq" | "kafka";

export interface ServiceFragment {
  /** Kebab-case id. Fragments with the same id describe the same service. */
  id: Fact<string>;
  /** Repository directory holding the service code, ending in `/`. Empty string for the root. */
  dir?: string;
  name?: Fact<string>;
  description?: Fact<string>;
  layer?: Fact<ServiceLayer>;
  dependsOn?: Fact<string>[];
  provides?: Capability;
  needs?: Fact<Capability>[];
  setupCommand?: Fact<string>;
  testCommand?: Fact<string>;
  image?: Fact<string>;
}

export interface OwnerRule {
  pattern: string;
  owners: string[];
  source: string;
}

export interface ProfileFragment {
  services: ServiceFragment[];
  /** `CODEOWNERS` rules, in file order. */
  ownerRules?: OwnerRule[];
  /** HTTP API descriptions, attached to the matching service when merging. */
  apis?: { dir: string; description: Fact<string> }[];
  /** Database schema locations, attached to the database service. */
  migrations?: { dir: string; source: string; engine?: Capability }[];
  project?: { name?: Fact<string>; description?: Fact<string> };
}

export interface ProfileAnalyzer {
  readonly id: string;
  detect(repoRoot: string): Promise<boolean>;
  analyze(repoRoot: string): Promise<ProfileFragment>;
}
