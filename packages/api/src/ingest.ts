/** `POST /v1/reports` and the read endpoints (R1.4 to R1.6, R21.4). */
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type { ApprovalCheck, BugReport } from "@antibug/core";
import { newId, type Store } from "@antibug/db";
import { sanitizeImages, type AttachmentStore } from "@antibug/integrations";
import { authenticate, type ApiKey } from "./auth";

export interface IngestDeps {
  store: Pick<Store, "findByMessage" | "createReport" | "getReport" | "getIncident">;
  queue: { enqueue(reportId: string): Promise<void> };
  storage: Pick<AttachmentStore, "put" | "delete">;
  profile: () => ApprovalCheck;
  apiKeys: readonly ApiKey[];
  rateLimit: { perMinute: number; redis?: Redis };
}

const MAX_TEXT = 20_000;
const MAX_ID = 200;
/** Files above the profile's limit that are still read, to be reported as rejected. */
const EXTRA_FILES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

interface Submission {
  text: string;
  messageId: string | undefined;
  reporter: string | undefined;
  images: Buffer[];
}

async function readSubmission(request: FastifyRequest, maxBytes: number, maxCount: number): Promise<Submission> {
  if (!request.isMultipart()) throw new HttpError(415, "send the report as multipart/form-data");
  const submission: Submission = { text: "", messageId: undefined, reporter: undefined, images: [] };
  const files = maxCount + EXTRA_FILES;
  // One byte over the limit is kept, so that the sanitizer sees that the file is too large.
  const parts = request.parts({ limits: { fileSize: maxBytes + 1, files, fields: 5, fieldSize: MAX_TEXT * 4, parts: files + 5 } });
  for await (const part of parts) {
    if (part.type === "file") {
      if (part.fieldname !== "image") throw new HttpError(400, "files must be sent in the field \"image\"");
      submission.images.push(await part.toBuffer());
      continue;
    }
    const value = String(part.value).trim();
    if (part.valueTruncated) throw new HttpError(400, `${part.fieldname} is too long`);
    if (part.fieldname === "text") submission.text = value;
    else if (part.fieldname === "message_id") submission.messageId = value || undefined;
    else if (part.fieldname === "reporter") submission.reporter = value || undefined;
    else throw new HttpError(400, `unknown field "${part.fieldname}"`);
  }
  return submission;
}

export async function ingestRoutes(app: FastifyInstance, deps: IngestDeps): Promise<void> {
  const clients = new WeakMap<FastifyRequest, string>();

  // The limit runs in `onRequest`, before authentication (`preParsing`), so that guessing keys is limited too.
  await app.register(rateLimit, {
    max: deps.rateLimit.perMinute,
    timeWindow: "1 minute",
    nameSpace: "antibug-rate:",
    ...(deps.rateLimit.redis ? { redis: deps.rateLimit.redis } : {}),
    keyGenerator: (request) => {
      const id = authenticate(deps.apiKeys, request);
      return id ? `key:${id}` : `ip:${request.ip}`;
    },
  });
  await app.register(multipart, { throwFileSizeLimit: false });

  app.addHook("preParsing", async (request) => {
    const id = authenticate(deps.apiKeys, request);
    if (!id) throw new HttpError(401, "a valid API key is required");
    clients.set(request, id);
  });

  app.post("/reports", async (request, reply) => {
    const client = clients.get(request)!;
    const approval = deps.profile();
    if (approval.status !== "approved") throw new HttpError(503, "there is no approved system profile");
    const { maxBytes, maxCount } = approval.profile.images;

    const submission = await readSubmission(request, maxBytes, maxCount);
    if (submission.text.length > MAX_TEXT) throw new HttpError(400, "text is too long");
    if (!submission.text && submission.images.length === 0) throw new HttpError(400, "send text, images or both");
    const header = request.headers["idempotency-key"];
    const messageId = submission.messageId ?? (typeof header === "string" && header ? header : newId());
    if (messageId.length > MAX_ID || (submission.reporter?.length ?? 0) > MAX_ID) {
      throw new HttpError(400, "message_id and reporter take up to 200 characters");
    }

    const duplicate = async (existing: { id: string; status: string }) => {
      // If queuing failed the first time, the retry of the client queues it now.
      if (existing.status === "queued") await deps.queue.enqueue(existing.id);
      return reply.code(200).send({ id: existing.id, status: existing.status, duplicate: true });
    };
    const known = await deps.store.findByMessage("api", client, messageId);
    if (known) return duplicate(known);

    const id = newId();
    const images = await sanitizeImages(submission.images, id, approval.profile.images);
    const stored: string[] = [];
    const discard = () => Promise.all(stored.map((key) => deps.storage.delete(key).catch(() => {})));
    let result: Awaited<ReturnType<IngestDeps["store"]["createReport"]>>;
    try {
      for (const attachment of images.attachments) {
        if (attachment.status !== "accepted") continue;
        await deps.storage.put(attachment.storageKey, images.data.get(attachment.id)!, attachment.mime);
        stored.push(attachment.storageKey);
      }
      const report: BugReport = {
        id,
        channel: { kind: "api", workspaceId: client, channelId: "api", threadId: messageId, messageId },
        reporter: { externalId: submission.reporter ?? client },
        receivedAt: new Date().toISOString(),
        originalText: submission.text,
        attachments: images.attachments,
        followUps: [],
        flags: [],
      };
      result = await deps.store.createReport(report);
    } catch (error) {
      await discard();
      throw error;
    }
    if (!result.created) {
      await discard();
      return duplicate(result.report);
    }

    await deps.queue.enqueue(id);
    return reply.code(202).send({
      id,
      status: "queued",
      attachments: images.attachments.map((a) =>
        a.status === "accepted" ? { status: a.status } : { status: a.status, rejectionReason: a.rejectionReason },
      ),
    });
  });

  // Anything that does not belong to the caller looks like it does not exist.
  app.get<{ Params: { id: string } }>("/reports/:id", async (request) => {
    const { id } = request.params;
    const report = UUID.test(id) ? await deps.store.getReport(id) : null;
    if (!report || report.channelKind !== "api" || report.workspaceId !== clients.get(request)) {
      throw new HttpError(404, "report not found");
    }
    const { workspaceId: _w, channelKind: _c, ...view } = report;
    return view;
  });

  app.get<{ Params: { id: string } }>("/incidents/:id", async (request) => {
    const { id } = request.params;
    const incident = UUID.test(id) ? await deps.store.getIncident(id, clients.get(request)!) : null;
    if (!incident) throw new HttpError(404, "incident not found");
    return incident;
  });
}
