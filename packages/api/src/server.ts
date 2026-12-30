import Fastify, { type FastifyInstance } from "fastify";
import { APP_NAME, loggerOptions, VERSION, type ApprovalCheck } from "@antibug/core";
import { DEFAULT_HEALTH_TIMEOUT_MS, runHealthChecks, type HealthChecker } from "./health";
import { dashboardRoutes, type DashboardDeps } from "./dashboard/routes";
import { emailRoutes, type EmailWebhookDeps } from "./email";
import { githubRoutes, type GitHubWebhookDeps } from "./github";
import { ingestRoutes, type IngestDeps } from "./ingest";
import { webhookRoutes, type WebhookDeps } from "./webhooks";

export interface BuildServerOptions {
  logger?: boolean;
  /** Dependencies reported by `/health`. With no checks, `/health` responds 200. */
  healthCheckers?: readonly HealthChecker[];
  /** Timeout per check, in ms. */
  healthTimeoutMs?: number;
  /** When given, `/health` responds 503 unless the profile is approved (R13.6). */
  profileStatus?: () => ApprovalCheck;
  /** Configuration warnings shown in `/health`, such as a service used without TLS. */
  warnings?: readonly string[];
  /** When given, the `/v1` endpoints are registered. */
  ingest?: IngestDeps;
  /** One `/webhooks/<channel>` endpoint each. */
  webhooks?: readonly WebhookDeps[];
  /** `/webhooks/email/mime`, for an inbound email provider. */
  emailWebhook?: EmailWebhookDeps;
  /** `/webhooks/github`, to resolve incidents. */
  githubWebhook?: GitHubWebhookDeps;
  /** The web pages, at the root. */
  dashboard?: DashboardDeps;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ? loggerOptions() : false });

  // Internal errors are logged, never sent to the client.
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error });
    return reply.code(status).send({ error: status === 500 ? "Internal server error" : error.message });
  });
  const checkers = options.healthCheckers ?? [];
  const timeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  app.get("/health", async (_req, reply) => {
    const report = await runHealthChecks(checkers, timeoutMs);
    const approval = options.profileStatus?.();
    const profile = approval && {
      profile: approval.status,
      ...(approval.status === "not_approved" ? { profileReason: approval.reason } : {}),
    };
    const status = approval?.status === "not_approved" ? "down" : report.status;
    if (status !== "ok") void reply.code(503);
    const warnings = options.warnings?.length ? { warnings: options.warnings } : {};
    return { ...report, ...profile, ...warnings, status, service: APP_NAME, version: VERSION };
  });

  const { ingest } = options;
  if (ingest) void app.register((scope) => ingestRoutes(scope, ingest), { prefix: "/v1" });
  const { dashboard } = options;
  if (dashboard) void app.register((scope) => dashboardRoutes(scope, dashboard));
  const { emailWebhook } = options;
  if (emailWebhook) void app.register((scope) => emailRoutes(scope, emailWebhook), { prefix: "/webhooks" });
  const { githubWebhook } = options;
  if (githubWebhook) void app.register((scope) => githubRoutes(scope, githubWebhook), { prefix: "/webhooks" });
  for (const webhook of options.webhooks ?? []) {
    void app.register((scope) => webhookRoutes(scope, webhook), { prefix: "/webhooks" });
  }

  return app;
}
