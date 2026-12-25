import type { Request, RequestHandler } from "express";
import type { Db } from "./db";

export interface SessionUser {
  id: number;
  email: string;
  name: string;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const users = new WeakMap<Request, SessionUser>();

/** Requires a valid session (`Authorization: Bearer <token>`). */
export function requireUser(db: Db): RequestHandler {
  return async (req, _res, next) => {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    const found = token
      ? await db.query<SessionUser>(
          `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.token = $1 AND s.expires_at > now()`,
          [token],
        )
      : undefined;
    const user = found?.rows[0];
    if (!user) throw new HttpError(401, "Please log in again");
    users.set(req, user);
    next();
  };
}

export function currentUser(req: Request): SessionUser {
  const user = users.get(req);
  if (!user) throw new HttpError(401, "Please log in again");
  return user;
}

/** A positive integer within the range of the Postgres `integer` type. */
export function positiveInt(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

export function text(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}
