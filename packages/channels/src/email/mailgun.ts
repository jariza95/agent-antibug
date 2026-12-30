/**
 * Signature of Mailgun's inbound routes: HMAC-SHA256 of `timestamp + token`. It does not cover the
 * message, so the request must also arrive over HTTPS, and each token is accepted once.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { SignatureError } from "../types";

export const MAX_AGE_SECONDS = 300;

export function verifyMailgun(
  fields: { timestamp?: string; token?: string; signature?: string },
  signingKey: string,
  now = new Date(),
): string {
  const { timestamp, token, signature } = fields;
  if (!timestamp || !token || !signature || !/^\d+$/.test(timestamp)) throw new SignatureError("the request is not signed");
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) throw new SignatureError("the request is too old");
  const expected = Buffer.from(createHmac("sha256", signingKey).update(timestamp + token).digest("hex"));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new SignatureError("the signature does not match");
  }
  return token;
}
