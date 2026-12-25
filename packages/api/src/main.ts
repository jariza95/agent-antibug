import { buildServer } from "./server";
import { createHealthConfigFromEnv } from "./health";

const port = Number(process.env["PORT"] ?? 8080);
const host = process.env["HOST"] ?? "0.0.0.0";

const health = createHealthConfigFromEnv();
const app = buildServer({
  logger: true,
  healthCheckers: health.checkers,
  healthTimeoutMs: health.timeoutMs,
});

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
