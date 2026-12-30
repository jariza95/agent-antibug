/**
 * `POST /webhooks/github`: an issue closed as completed, or a merged Pull Request that closes one,
 * resolves its incident (R14.1). The worker then tells the reporters and writes what was learnt.
 */
import type { FastifyInstance } from "fastify";
import type { Store } from "@antibug/db";
import { resolvedIssues, verifyGitHubSignature, type TriageQueue } from "@antibug/integrations";

export interface GitHubWebhookDeps {
  secret: string;
  store: Pick<Store, "resolveByIssue">;
  queue: Pick<TriageQueue, "resolve">;
  /** Closing an issue and merging its Pull Request arrive as two events: wait for both. */
  delayMs?: number;
}

const MAX_BODY = 5 * 1024 * 1024;
const DELAY_MS = 30_000;

export async function githubRoutes(app: FastifyInstance, deps: GitHubWebhookDeps): Promise<void> {
  // The signature covers the exact bytes, so nothing may parse the body before it is checked.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

  app.post("/github", { bodyLimit: MAX_BODY }, async (request, reply) => {
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    if (!(await verifyGitHubSignature(deps.secret, body, request.headers["x-hub-signature-256"]))) {
      request.log.warn("rejected webhook request");
      return reply.code(401).send({ error: "invalid signature" });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      return reply.code(400).send({ error: "send the webhook as application/json" });
    }
    for (const event of resolvedIssues(request.headers["x-github-event"], payload)) {
      const key = event.pullRequest ? `pr${event.pullRequest.number}` : "issue";
      for (const incidentId of await deps.store.resolveByIssue(event)) {
        await deps.queue.resolve(incidentId, key, deps.delayMs ?? DELAY_MS);
      }
    }
    return { ok: true };
  });
}
