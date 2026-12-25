import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Router } from "express";
import type { Db } from "../db";
import { HttpError, currentUser, requireUser, text } from "../http";

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const SESSION_HOURS = 24;

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt, 32)).toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const actual = await derive(password, Buffer.from(salt, "hex"), 32);
  const expected = Buffer.from(hash, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

async function createSession(db: Db, userId: number): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await db.query(
    `INSERT INTO sessions (token, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [token, userId, SESSION_HOURS],
  );
  return token;
}

export function authRoutes(db: Db): Router {
  const router = Router();

  router.post("/signup", async (req, res) => {
    const email = text(req.body?.email)?.toLowerCase();
    const name = text(req.body?.name);
    const password = text(req.body?.password);
    if (!email?.includes("@") || !name || !password || password.length < 8) {
      throw new HttpError(400, "Name, valid email and a password of 8 characters are required");
    }
    const inserted = await db.query<{ id: number }>(
      `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [email, name, await hashPassword(password)],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new HttpError(409, "Email already registered");
    res.status(201).json({ token: await createSession(db, id), user: { id, email, name } });
  });

  router.post("/login", async (req, res) => {
    const email = text(req.body?.email)?.toLowerCase();
    const password = text(req.body?.password);
    const found = email
      ? await db.query<{ id: number; email: string; name: string; password_hash: string }>(
          "SELECT id, email, name, password_hash FROM users WHERE email = $1",
          [email],
        )
      : undefined;
    const user = found?.rows[0];
    if (!user || !password || !(await verifyPassword(password, user.password_hash))) {
      throw new HttpError(401, "Wrong email or password");
    }
    res.json({ token: await createSession(db, user.id), user: { id: user.id, email: user.email, name: user.name } });
  });

  router.get("/me", requireUser(db), (req, res) => {
    res.json({ user: currentUser(req) });
  });

  // Does not reveal whether the email exists. Sending is simulated.
  router.post("/password-reset", (_req, res) => {
    res.status(202).json({ message: "If the account exists, an email is on its way" });
  });

  return router;
}
