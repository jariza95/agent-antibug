/** `agent-antibug user create`: a dashboard user (R15.1). */
import type { Command } from "commander";
import { askPassword, createDashboardStore, createPool, createUser, ROLES } from "@antibug/db";
import { loadEnvFile } from "./env";
import type { CliIo } from "./program";

export function addUserCommand(program: Command, io: CliIo): void {
  program
    .command("user")
    .description("dashboard users")
    .command("create")
    .description("create a user; needs DATABASE_URL to reach the database (see the README for Docker)")
    .argument("<email>", "email to log in with")
    .option("--role <role>", `one of ${ROLES.join(", ")}`, "viewer")
    .action(async (email: string, options: { role: string }, command: Command) => {
      loadEnvFile();
      const url = process.env["DATABASE_URL"];
      const key = process.env["ANTIBUG_DATA_KEY"];
      if (!url || !key) return command.error("DATABASE_URL and ANTIBUG_DATA_KEY must be set");
      const pool = createPool(url);
      try {
        await createUser(createDashboardStore(pool, key), email, options.role, await askPassword());
        io.out(`Created ${options.role} ${email.toLowerCase()}\n`);
      } catch (error) {
        command.error((error as Error).message);
      } finally {
        await pool.end();
      }
    });
}
