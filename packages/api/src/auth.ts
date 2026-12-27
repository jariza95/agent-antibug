/** API keys for `/v1`. Each key has a name, which identifies the client in the data. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

export interface ApiKey {
  id: string;
  digest: Buffer;
}

const MIN_SECRET_LENGTH = 24;
const digestOf = (secret: string) => createHash("sha256").update(secret).digest();

/** `ANTIBUG_API_KEYS`: `name:secret` pairs separated by commas. */
export function parseApiKeys(value: string | undefined): ApiKey[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const separator = entry.indexOf(":");
      const id = entry.slice(0, separator);
      const secret = entry.slice(separator + 1);
      // The message never includes the entry: it holds the secret.
      if (separator < 1 || !/^[\w-]{1,40}$/.test(id) || secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`ANTIBUG_API_KEYS entries must be name:secret, with a secret of at least ${MIN_SECRET_LENGTH} characters`);
      }
      return { id, digest: digestOf(secret) };
    });
}

/** The id of the key in `Authorization: Bearer` or `X-API-Key`, or `null`. */
export function authenticate(keys: readonly ApiKey[], request: FastifyRequest): string | null {
  const header = request.headers["x-api-key"];
  const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];
  const secret = bearer ?? (typeof header === "string" ? header : undefined);
  if (!secret) return null;
  const digest = digestOf(secret);
  // Every key is compared, so that the time does not say which one was close.
  let found: string | null = null;
  for (const key of keys) if (timingSafeEqual(key.digest, digest)) found = key.id;
  return found;
}
