/** Settings of the `api` and `worker` services, validated at startup (design.md §2.4.1 and §10.3). */
import { readFileSync } from "node:fs";
import { z } from "zod";

/** Variables that may also come from a file, as with Docker secrets: `NAME_FILE`. */
const FILE_BACKED = [
  "DATABASE_URL",
  "REDIS_URL",
  "ANTIBUG_DATA_KEY",
  "ANTIBUG_API_KEYS",
  "LITELLM_MASTER_KEY",
  "SLACK_SIGNING_SECRET",
  "SLACK_BOT_TOKEN",
  "GITHUB_APP_PRIVATE_KEY",
  "SENTRY_AUTH_TOKEN",
  "IMAP_URL",
  "SMTP_URL",
  "MAILGUN_SIGNING_KEY",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
];

const url = (protocols: string[]) =>
  z.string().refine((value) => {
    try {
      return protocols.includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, `must be a URL starting with ${protocols.join(" or ")}//`);

const flag = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .default(fallback ? "true" : "false")
    .transform((v) => v === "true");

const ServiceEnvSchema = z.object({
  DATABASE_URL: url(["postgres:", "postgresql:"]),
  REDIS_URL: url(["redis:", "rediss:"]),
  ANTIBUG_DATA_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hexadecimal characters"),
  EMBEDDING_DIM: z.coerce.number().int().min(1).max(2000).default(1536),
  S3_ENDPOINT: url(["http:", "https:"]).default("http://localhost:9000"),
  /** Only for the bundled MinIO; an external bucket must already exist. */
  S3_CREATE_BUCKET: flag(false),
});
export type ServiceConfig = z.infer<typeof ServiceEnvSchema>;

/** `env` with `NAME_FILE` contents filled in. Does not change `env`. */
export function withSecretFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const name of FILE_BACKED) {
    const file = env[`${name}_FILE`];
    if (file && !env[name]) result[name] = readFileSync(file, "utf8").trim();
  }
  return result;
}

/** Errors name the variables, never their values (R18.2). */
export function loadServiceConfig(env: NodeJS.ProcessEnv): ServiceConfig {
  const parsed = ServiceEnvSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => {
    const name = String(issue.path[0]);
    return `${name} ${env[name] ? issue.message : "is not set"}`;
  });
  throw new Error(`invalid configuration: ${problems.join("; ")}`);
}

/** Hosts reached over the internal network of the compose file, or this machine. */
const LOCAL_HOSTS = new Set(["postgres", "redis", "minio", "greenmail", "localhost", "127.0.0.1", "::1", "[::1]"]);

/** Whether a mail server is reached over the network without TLS from the start. */
export const isRemoteMail = (url: string): boolean => !LOCAL_HOSTS.has(new URL(url).hostname);

/** A warning for each external data service used without TLS (R19.10). */
export function tlsWarnings(config: ServiceConfig): string[] {
  const secure: [name: string, value: string, ok: (u: URL) => boolean, hint: string][] = [
    [
      "DATABASE_URL",
      config.DATABASE_URL,
      (u) => ["require", "verify-ca", "verify-full"].includes(u.searchParams.get("sslmode") ?? ""),
      "add ?sslmode=require",
    ],
    ["REDIS_URL", config.REDIS_URL, (u) => u.protocol === "rediss:", "use rediss://"],
    ["S3_ENDPOINT", config.S3_ENDPOINT, (u) => u.protocol === "https:", "use https://"],
  ];
  return secure.flatMap(([name, value, ok, hint]) => {
    const parsed = new URL(value);
    return LOCAL_HOSTS.has(parsed.hostname) || ok(parsed) ? [] : [`${name} points to another host without TLS: ${hint}`];
  });
}
