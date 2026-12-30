/** Server-side sessions in Redis: the cookie only holds a random id (design.md §10.2). */
import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import type { Role } from "@antibug/db";

export interface Session {
  userId: string;
  email: string;
  role: Role;
  /** Sent back by every form, so that other sites cannot act in this session. */
  csrf: string;
}

export interface SessionStore {
  create(user: Omit<Session, "csrf">): Promise<string>;
  get(id: string): Promise<Session | null>;
  destroy(id: string): Promise<void>;
}

export const SESSION_SECONDS = 8 * 60 * 60;

const token = () => randomBytes(32).toString("base64url");
const key = (id: string) => `antibug-session:${id}`;

export const redisSessions = (redis: Redis): SessionStore => ({
  async create(user) {
    const id = token();
    await redis.set(key(id), JSON.stringify({ ...user, csrf: token() }), "EX", SESSION_SECONDS);
    return id;
  },
  async get(id) {
    const value = await redis.get(key(id));
    return value ? (JSON.parse(value) as Session) : null;
  },
  async destroy(id) {
    await redis.del(key(id));
  },
});
