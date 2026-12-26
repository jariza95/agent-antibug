import { existsSync } from "node:fs";
import { resolveFile } from "./files";

/**
 * Loads `ANTIBUG_ENV_FILE`, or `deploy/.env`, so that the commands that call services find the
 * same settings as Docker Compose. Variables already set are not changed.
 */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env): void {
  const file = resolveFile(env["ANTIBUG_ENV_FILE"] || "deploy/.env");
  if (existsSync(file)) process.loadEnvFile(file);
}
