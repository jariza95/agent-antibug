import {
  checkPostgres,
  checkRedis,
  checkStorage,
  createAttachmentStore,
  createRedis,
  loadServiceConfig,
  tlsWarnings,
  TriageQueue,
  withSecretFiles,
} from "@antibug/integrations";
import { SlackAdapter } from "@antibug/channels";
import { createPool, createStore, migrate } from "@antibug/db";
import { parseApiKeys } from "./auth";
import { httpChecker } from "./health";
import { profilePathFromEnv, readApproval } from "./profile";
import { buildServer } from "./server";

const env = withSecretFiles(process.env);
const config = loadServiceConfig(env);
const apiKeys = parseApiKeys(env["ANTIBUG_API_KEYS"]);
const profilePath = profilePathFromEnv(env);

const pool = createPool(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL);
const storage = createAttachmentStore(env);

await checkPostgres(pool);
await migrate(pool, config.EMBEDDING_DIM);
const redisWarning = await checkRedis(redis);
await checkStorage(storage, { createBucket: config.S3_CREATE_BUCKET });
const warnings = [...tlsWarnings(config), ...(redisWarning ? [redisWarning] : [])];

const queue = new TriageQueue(redis);
const litellm = (env["LITELLM_URL"] || "http://localhost:4000").replace(/\/+$/, "");
const rateLimit = Number(env["RATE_LIMIT_PER_MINUTE"]);

const store = createStore(pool, config.ANTIBUG_DATA_KEY);
// Slack is received only when its signing secret is set.
const signingSecret = env["SLACK_SIGNING_SECRET"];
const slackChannels = (env["SLACK_CHANNELS"] ?? "").split(",").map((c) => c.trim()).filter(Boolean);

const app = buildServer({
  logger: true,
  webhooks: signingSecret
    ? [{ adapter: new SlackAdapter({ signingSecret }), store, queue, profile: () => readApproval(profilePath), channels: slackChannels }]
    : [],
  healthCheckers: [
    { name: "postgres", check: async () => void (await pool.query("SELECT 1")) },
    { name: "redis", check: async () => void (await redis.ping()) },
    { name: "storage", check: () => storage.ping() },
    httpChecker("litellm", `${litellm}/health/liveliness`),
  ],
  healthTimeoutMs: Number(env["HEALTH_TIMEOUT_MS"]) || 2000,
  profileStatus: () => readApproval(profilePath),
  warnings,
  ingest: {
    store,
    queue,
    storage,
    profile: () => readApproval(profilePath),
    apiKeys,
    rateLimit: { perMinute: rateLimit > 0 ? rateLimit : 60, redis },
  },
});

redis.on("error", (error) => app.log.error({ err: error }, "redis error"));
pool.on("error", (error) => app.log.error({ err: error }, "postgres error"));
for (const warning of warnings) app.log.warn(warning);
if (apiKeys.length === 0) app.log.warn("ANTIBUG_API_KEYS is empty: every request to /v1 will be rejected");

const approval = readApproval(profilePath);
if (approval.status === "not_approved") {
  app.log.error(`no reports will be processed: the profile at ${profilePath} is ${approval.reason}. Run "agent-antibug profile approve".`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app
      .close()
      .then(() => queue.close())
      .then(() => Promise.all([pool.end(), redis.quit()]))
      .finally(() => process.exit(0));
  });
}

try {
  await app.listen({ port: Number(env["PORT"] ?? 8080), host: env["HOST"] ?? "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}