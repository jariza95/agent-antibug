import { resolve } from "node:path";
import { pino } from "pino";
import { loggerOptions } from "@antibug/core";
import { createPool, createStore, migrate } from "@antibug/db";
import { createDecisionEngine } from "@antibug/decider";
import {
  checkPostgres,
  checkRedis,
  checkStorage,
  createAttachmentStore,
  createPiiScrubber,
  createRedis,
  loadServiceConfig,
  tlsWarnings,
  TriageQueue,
  withSecretFiles,
} from "@antibug/integrations";
import { createChatModel, createLlm } from "@antibug/pipeline";
import { requireApprovedProfile } from "./profile";
import { createTriageWorker } from "./worker";

const logger = pino(loggerOptions());
const env = withSecretFiles(process.env);
const config = loadServiceConfig(env);
const profilePath = resolve(env["INIT_CWD"] ?? process.cwd(), env["ANTIBUG_PROFILE"] || "system-profile.yaml");

const pool = createPool(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL);
const storage = createAttachmentStore(env);
pool.on("error", (error) => logger.error({ err: error }, "postgres error"));
redis.on("error", (error) => logger.error({ err: error }, "redis error"));

await checkPostgres(pool);
await migrate(pool, config.EMBEDDING_DIM);
const redisWarning = await checkRedis(redis);
await checkStorage(storage, { createBucket: config.S3_CREATE_BUCKET });
for (const warning of [...tlsWarnings(config), ...(redisWarning ? [redisWarning] : [])]) logger.warn(warning);

const store = createStore(pool, config.ANTIBUG_DATA_KEY);
const queue = new TriageQueue(redis);
const worker = createTriageWorker({
  connection: redis,
  queue,
  profile: () => requireApprovedProfile(profilePath),
  deps: {
    store,
    storage,
    llmModel: env["LLM_CHAT_MODEL"] ? `antibug-chat (${env["LLM_CHAT_MODEL"]})` : "antibug-chat",
    triage: {
      model: createChatModel(env),
      decider: createDecisionEngine(env, (message) => logger.warn(message)),
      pii: createPiiScrubber(env),
      vision: (alias) => createLlm(alias, env),
      log: (node, message) => logger.warn({ node }, message),
    },
  },
  log: (level, message, fields = {}) => logger[level](fields, message),
});
logger.info("worker waiting for reports");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Lets the report being processed finish.
    void worker
      .close()
      .then(() => queue.close())
      .then(() => Promise.all([pool.end(), redis.quit()]))
      .finally(() => process.exit(0));
  });
}
