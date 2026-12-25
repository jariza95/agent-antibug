import { buildServer } from "./server";
import { createHealthConfigFromEnv } from "./health";
import { profilePathFromEnv, readApproval } from "./profile";

const port = Number(process.env["PORT"] ?? 8080);
const host = process.env["HOST"] ?? "0.0.0.0";

const health = createHealthConfigFromEnv();
const profilePath = profilePathFromEnv();
const app = buildServer({
  logger: true,
  healthCheckers: health.checkers,
  healthTimeoutMs: health.timeoutMs,
  profileStatus: () => readApproval(profilePath),
});

const approval = readApproval(profilePath);
if (approval.status === "not_approved") {
  app.log.error(`
o reports will be processed: the profile at ${profilePath} is ${approval.reason}. Run "agent-antibug profile approve".`);
}

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
