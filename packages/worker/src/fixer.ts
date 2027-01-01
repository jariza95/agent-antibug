/**
 * The `fixer` service: takes the fix jobs, one at a time. It runs apart from the `worker` because it
 * is the only process that can start containers, and it reads no message or file of a reporter.
 */
import { resolve } from "node:path";
import { Worker } from "bullmq";
import { pino } from "pino";
import { loggerOptions } from "@antibug/core";
import { createPool, createStore, migrate } from "@antibug/db";
import { attemptFix, DockerSandbox } from "@antibug/fixer";
import {
  checkPostgres,
  checkRedis,
  checkStorage,
  createAttachmentStore,
  createRedis,
  FIX_QUEUE,
  GitHubCodeHost,
  GitHubIssueTracker,
  githubOptions,
  loadServiceConfig,
  QUEUE_PREFIX,
  withSecretFiles,
  type IncidentJob,
} from "@antibug/integrations";
import { createLlm } from "@antibug/pipeline";
import { runFixJob } from "./fix";
import { requireApprovedProfile } from "./profile";

const logger = pino(loggerOptions());
const env = withSecretFiles(process.env);
const config = loadServiceConfig(env);
const profilePath = resolve(env["INIT_CWD"] ?? process.cwd(), env["ANTIBUG_PROFILE"] || "system-profile.yaml");

const github = githubOptions(env);
if (!github) throw new Error("the fix agent needs GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY");

const pool = createPool(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL);
const storage = createAttachmentStore(env);
pool.on("error", (error) => logger.error({ err: error }, "postgres error"));
redis.on("error", (error) => logger.error({ err: error }, "redis error"));

await checkPostgres(pool);
await migrate(pool, config.EMBEDDING_DIM);
await checkRedis(redis);
await checkStorage(storage, { createBucket: config.S3_CREATE_BUCKET });

const store = createStore(pool, config.ANTIBUG_DATA_KEY);
const sandbox = new DockerSandbox();
const code = new GitHubCodeHost(github);
const tracker = new GitHubIssueTracker(github);
const model = createLlm("antibug-fix", env);

await sandbox.removeLeftovers();
for (const incidentId of await store.abandonRunningFixes()) {
  await store.giveToPerson(incidentId, "The automatic fix was interrupted.");
}

const worker = new Worker<IncidentJob>(
  FIX_QUEUE,
  (job) =>
    runFixJob(job.data.incidentId, requireApprovedProfile(profilePath), {
      store,
      storage,
      tracker,
      attempt: (request) => attemptFix(request, { sandbox, code, model }),
      log: (level, message, fields = {}) => logger[level](fields, message),
    }),
  { connection: redis, prefix: QUEUE_PREFIX, concurrency: 1 },
);
worker.on("failed", (job, error) => logger.error({ incidentId: job?.data.incidentId, err: error }, "fix job failed"));
worker.on("error", (error) => logger.error({ err: error }, "queue error"));
logger.info("fixer waiting for incidents");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Without waiting for the attempt: its containers are removed at the next start.
    void worker
      .close(true)
      .then(() => Promise.all([pool.end(), redis.quit()]))
      .finally(() => process.exit(0));
  });
}
