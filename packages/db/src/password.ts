/** Passwords of dashboard users (R15.1). */
import { hash, verify } from "@node-rs/argon2";

export const MIN_PASSWORD_LENGTH = 12;

/** Argon2id with the library's defaults. */
export const hashPassword = (password: string): Promise<string> => hash(password);

export const verifyPassword = (digest: string, password: string): Promise<boolean> => verify(digest, password).catch(() => false);
