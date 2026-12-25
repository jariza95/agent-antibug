import Fastify, { type FastifyInstance } from "fastify";
import { APP_NAME, VERSION } from "@antibug/core";
import { DEFAULT_HEALTH_TIMEOUT_MS, runHealthChecks, type HealthChecker } from "./health";

export interface BuildServerOptions {
  logger?: boolean;
  /** Dependencies reported by `/health`. With no checks, `/health` responds 200. */
  healthCheckers?: readonly HealthChecker[];
  /** Timeout per check, in ms. */
  healthTimeoutMs?: number;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  const checkers = options.healthCheckers ?? [];
  const timeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  app.get("/health", async (_req, reply) => {
    const report = await runHealthChecks(checkers, timeoutMs);
    if (report.status !== "ok") void reply.code(503);
    return { ...report, service: APP_NAME, version: VERSION };
  });

  return app;
}
