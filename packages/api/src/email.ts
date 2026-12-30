/**
 * `POST /webhooks/email`: Mailgun's inbound routes forwarding the raw message. The route's URL has
 * to end in `mime` for Mailgun to send it, hence `/webhooks/email/mime`.
 */
import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { receiveEmail, SignatureError, verifyMailgun, type EmailIntakeDeps } from "@antibug/channels";

export interface EmailWebhookDeps {
  signingKey: string;
  intake: EmailIntakeDeps;
  /** Whether this token was not used before, so that a request cannot be replayed. */
  firstUse: (token: string) => Promise<boolean>;
}

const MAX_BYTES = 25 * 1024 * 1024;

async function readFields(request: FastifyRequest): Promise<Record<string, string>> {
  if (!request.isMultipart()) return Object.fromEntries(new URLSearchParams(String(request.body ?? "")));
  const fields: Record<string, string> = {};
  for await (const part of request.parts({ limits: { fieldSize: MAX_BYTES, fileSize: MAX_BYTES, parts: 100 } })) {
    // The raw message already holds the attachments, so files are read and dropped.
    if (part.type === "file") await part.toBuffer();
    else fields[part.fieldname] = String(part.value);
  }
  return fields;
}

export async function emailRoutes(app: FastifyInstance, deps: EmailWebhookDeps): Promise<void> {
  await app.register(multipart, { throwFileSizeLimit: false });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => done(null, body));

  app.post("/email/mime", { bodyLimit: MAX_BYTES }, async (request, reply) => {
    const fields = await readFields(request);
    try {
      const token = verifyMailgun(fields, deps.signingKey);
      if (!(await deps.firstUse(token))) throw new SignatureError("the token was already used");
    } catch (error) {
      if (!(error instanceof SignatureError)) throw error;
      request.log.warn({ reason: error.message }, "rejected webhook request");
      return reply.code(401).send({ error: "invalid signature" });
    }
    const raw = fields["body-mime"];
    // 406 tells Mailgun not to try again.
    if (!raw) return reply.code(406).send({ error: "the route must forward the raw message" });
    const result = await receiveEmail(Buffer.from(raw, "utf8"), deps.intake);
    // Mailgun tries again later.
    if (result.status === "not_ready") return reply.code(503).send({ error: "there is no approved system profile" });
    return { status: result.status };
  });
}
