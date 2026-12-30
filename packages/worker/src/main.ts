import { resolve } from "node:path";
import { pino } from "pino";
import {
  channelRegistry,
  EmailSender,
  ImapEmailSource,
  receiveEmail,
  SlackAdapter,
  type ChannelSender,
} from "@antibug/channels";
import { loggerOptions } from "@antibug/core";
import { createPool, createStore, migrate } from "@antibug/db";
import { createDecisionEngine } from "@antibug/decider";
import {
  checkPostgres,
  checkRedis,
  checkStorage,
  createAttachmentStore,
  createIssueTracker,
  createObservabilityProvider,
  createImageRedactor,
  createPiiScrubber,
  createRedis,
  isRemoteMail,
  underLimit,
  loadServiceConfig,
  tlsWarnings,
  TriageQueue,
  withSecretFiles,
} from "@antibug/integrations";
import { createChatModel, createEmbedder, createLlm, fromEnglish, writeKnowledge } from "@antibug/pipeline";
import { createIncidentWorkers } from "./incidents";
import { createOutboxWorker } from "./outbox";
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
const botToken = env["SLACK_BOT_TOKEN"];
const emailAddress = env["EMAIL_ADDRESS"];
const smtpUrl = env["SMTP_URL"];
const imapUrl = env["IMAP_URL"];
if ((smtpUrl || imapUrl) && !emailAddress) throw new Error("set EMAIL_ADDRESS together with SMTP_URL or IMAP_URL");
const senders: ChannelSender[] = botToken ? [new SlackAdapter({ botToken })] : [];
if (smtpUrl && emailAddress) {
  senders.push(new EmailSender({ smtpUrl, address: emailAddress, requireTls: isRemoteMail(smtpUrl) }));
}
if (imapUrl && !smtpUrl) logger.warn("SMTP_URL is not set: email reports get no replies");
const channels = channelRegistry(senders);
if (env["SLACK_SIGNING_SECRET"] && !botToken) logger.warn("SLACK_BOT_TOKEN is not set: Slack reports get no files and no replies");
const observability = createObservabilityProvider(env);
if (!observability) logger.warn("Sentry is not configured: priorities do not use production errors");
const worker = createTriageWorker({
  connection: redis,
  queue,
  profile: () => requireApprovedProfile(profilePath),
  deps: {
    store,
    storage,
    queue,
    channels,
    llmModel: env["LLM_CHAT_MODEL"] ? `antibug-chat (${env["LLM_CHAT_MODEL"]})` : "antibug-chat",
    triage: {
      model: createChatModel(env),
      redact: createImageRedactor(createPiiScrubber(env)),
      decider: createDecisionEngine(env, (message) => logger.warn(message)),
      pii: createPiiScrubber(env),
      vision: (alias) => createLlm(alias, env),
      ...(observability ? { observability } : {}),
      dedup: {
        embed: createEmbedder(env),
        candidates: (embedding, options) => store.findSimilarIncidents(embedding, options),
        known: (embedding, options) => store.findKnownIssues(embedding, options),
      },
      log: (node, message) => logger.warn({ node }, message),
    },
  },
  log: (level, message, fields = {}) => logger[level](fields, message),
});
const outbox = createOutboxWorker({ connection: redis, store, channels, log: (level, message, fields = {}) => logger[level](fields, message) });
const tracker = createIssueTracker(env);
if (!tracker) logger.warn("GitHub is not configured: incidents get no issue");
const incidentWorkers = await createIncidentWorkers({
  connection: redis,
  queue,
  profile: () => requireApprovedProfile(profilePath),
  deps: {
    store,
    queue,
    channels,
    tracker,
    translate: (english, language) => fromEnglish(createChatModel(env), english, language),
    learn: (bug) => writeKnowledge(createChatModel(env), createPiiScrubber(env), bug),
    log: (level, message, fields = {}) => logger[level](fields, message),
  },
});
let mailbox: ImapEmailSource | undefined;
if (imapUrl && emailAddress) {
  const perHour = Number(env["EMAIL_MAX_PER_HOUR"]) || 10;
  const intake = {
    address: emailAddress,
    store,
    queue,
    storage,
    profile: () => {
      try {
        return requireApprovedProfile(profilePath);
      } catch {
        return null;
      }
    },
    allow: (sender: string) => underLimit(redis, `email:${sender}`, perHour, 3600),
  };
  mailbox = new ImapEmailSource({
    url: imapUrl,
    requireTls: isRemoteMail(imapUrl),
    pollMs: (Number(env["EMAIL_POLL_SECONDS"]) || 30) * 1000,
    receive: (raw) => receiveEmail(raw, intake),
    log: (level, message, fields = {}) => logger[level](fields, message),
  });
  mailbox.start();
}
logger.info("worker waiting for reports");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Lets the report being processed finish.
    void Promise.all([worker.close(), outbox.close(), incidentWorkers.close(), mailbox?.stop()])
      .then(() => queue.close())
      .then(() => Promise.all([pool.end(), redis.quit()]))
      .finally(() => process.exit(0));
  });
}
