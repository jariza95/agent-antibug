/**
 * Creates a dashboard user (R15.1). In the containers, from the repository root:
 *
 *   docker compose -f deploy/docker-compose.yml exec api node --import tsx packages/db/src/create-user.ts you@example.com admin
 *
 * The password is asked for, or read from `ANTIBUG_PASSWORD`.
 */
import { pathToFileURL } from "node:url";
import { createDashboardStore, createPool } from "./index";
import { hashPassword, MIN_PASSWORD_LENGTH } from "./password";
import { ROLES, type DashboardStore, type Role } from "./dashboard";

/** Throws with a message for the person if something is wrong. */
export async function createUser(store: Pick<DashboardStore, "createUser">, email: string, role: string, password: string): Promise<void> {
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("give an email address");
  if (!ROLES.includes(role as Role)) throw new Error(`the role must be one of ${ROLES.join(", ")}`);
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`the password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  if (!(await store.createUser(email, await hashPassword(password), role as Role))) throw new Error(`${email} already exists`);
}

/** Asks on the terminal without showing what is typed. */
export async function askPassword(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env["ANTIBUG_PASSWORD"]) return env["ANTIBUG_PASSWORD"];
  const { stdin, stderr } = process;
  stderr.write("Password: ");
  const raw = stdin.isTTY;
  if (raw) stdin.setRawMode(true);
  let typed = "";
  try {
    for await (const chunk of stdin) {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n" || char === "\u0004") return typed;
        if (char === "\u0003") throw new Error("cancelled");
        typed = char === "\u007f" || char === "\b" ? typed.slice(0, -1) : typed + char;
      }
    }
    return typed;
  } finally {
    if (raw) stdin.setRawMode(false);
    stderr.write("\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [email = "", role = "viewer"] = process.argv.slice(2);
  const url = process.env["DATABASE_URL"];
  const key = process.env["ANTIBUG_DATA_KEY"];
  if (!url || !key) throw new Error("DATABASE_URL and ANTIBUG_DATA_KEY must be set");
  const pool = createPool(url);
  try {
    await createUser(createDashboardStore(pool, key), email, role, await askPassword());
    console.log(`Created ${role} ${email.toLowerCase()}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
