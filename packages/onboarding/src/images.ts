import type { Capability, ServiceLayer } from "./types";

interface ImageKind {
  match: RegExp;
  layer: ServiceLayer;
  provides?: Capability;
  label: string;
}

const KINDS: readonly ImageKind[] = [
  { match: /postgres|pgvector|timescale/, layer: "database", provides: "postgres", label: "PostgreSQL database" },
  { match: /mysql|mariadb/, layer: "database", provides: "mysql", label: "MySQL database" },
  { match: /mongo/, layer: "database", provides: "mongodb", label: "MongoDB database" },
  { match: /redis|valkey/, layer: "infrastructure", provides: "redis", label: "Redis cache and queue" },
  { match: /rabbitmq/, layer: "infrastructure", provides: "rabbitmq", label: "RabbitMQ message broker" },
  { match: /kafka|redpanda/, layer: "infrastructure", provides: "kafka", label: "Kafka event stream" },
  { match: /nginx|traefik|caddy|envoy|haproxy/, layer: "infrastructure", label: "Reverse proxy" },
  { match: /minio|localstack/, layer: "infrastructure", label: "Object storage" },
  { match: /elasticsearch|opensearch|meilisearch/, layer: "database", label: "Search engine" },
];

/** Classifies a well-known container image by its name (without registry or tag). */
export function classifyImage(image: string): ImageKind | undefined {
  const name = image.split("@")[0]!.split("/").pop()!.split(":")[0]!.toLowerCase();
  return KINDS.find((kind) => kind.match.test(name));
}
