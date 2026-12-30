/** The dashboard: server-rendered pages (R15, design.md §10.2). */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import { Eta } from "eta";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { reassess, type ApprovalCheck, type Priority } from "@antibug/core";
import {
  CorrectionError,
  hashPassword,
  ROLES,
  verifyPassword,
  type Actor,
  type Assess,
  type CorrectionStore,
  type DashboardStore,
  type IncidentFilters,
  type Role,
} from "@antibug/db";
import type { AttachmentStore, DeadJob } from "@antibug/integrations";
import { SESSION_SECONDS, type Session, type SessionStore } from "./sessions";

export interface DashboardDeps {
  store: Pick<DashboardStore, "findUser" | "listIncidents" | "getIncidentDetail" | "findAttachment" | "requeue" | "audit" | "metrics">;
  sessions: SessionStore;
  storage: Pick<AttachmentStore, "get">;
  queue: { deadJobs(): Promise<DeadJob[]>; retry(reportId: string): Promise<void>; act(incidentId: string, changeId?: string): Promise<void> };
  corrections: Pick<CorrectionStore, "correct" | "confirm" | "split" | "merge">;
  /** Needed to recompute urgency and route after a correction. */
  profile: () => ApprovalCheck;
  /** Whether this is at most the `max`-th time for `key` in the window. */
  limit: (key: string, max: number, windowSeconds: number) => Promise<boolean>;
  /** Show a warning: the answers of the Decider are made up. */
  fakeDecider: boolean;
}

const COOKIE = "antibug_session";
const LOGIN_ATTEMPTS = 10;
const LOGIN_WINDOW_SECONDS = 900;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAYERS = ["frontend", "backend", "database", "architecture", "infrastructure", "server_outage", "unknown"];
const PRIORITIES = ["P0", "P1", "P2", "P3", "P4"];
const FILTERS = ["priority", "layer", "service", "channel", "language", "route", "status"] as const;

export const atLeast = (role: Role, needed: Role): boolean => ROLES.indexOf(role) >= ROLES.indexOf(needed);

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** Only web addresses become links. */
export const webUrl = (value: unknown): string | null => (typeof value === "string" && /^https?:\/\//i.test(value) ? value : null);

export async function dashboardRoutes(app: FastifyInstance, deps: DashboardDeps): Promise<void> {
  const eta = new Eta({ views: fileURLToPath(new URL("../../views", import.meta.url)), autoEscape: true, cache: true });
  const htmx = await readFile(createRequire(import.meta.url).resolve("htmx.org/dist/htmx.min.js"), "utf8");
  const style = await readFile(new URL("../../views/style.css", import.meta.url), "utf8");
  // Checked when the email is unknown, so that the time does not say which accounts exist.
  const noUser = await hashPassword("no user has this password");

  await app.register(cookie);
  await app.register(formbody, { bodyLimit: 16 * 1024 });

  app.addHook("onSend", async (_request, reply) => {
    void reply.headers({
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
    });
    if (!reply.hasHeader("cache-control")) void reply.header("cache-control", "no-store");
  });

  const sessions = new WeakMap<FastifyRequest, Session>();

  const render = (reply: FastifyReply, view: string, data: object, session?: Session) =>
    reply.type("text/html; charset=utf-8").send(
      eta.render(view, { ...data, session, fakeDecider: deps.fakeDecider, atLeast, webUrl }),
    );

  /** A browser sends the origin of the page that made the request: it must be ours. */
  const sameOrigin = (request: FastifyRequest) => {
    const { origin, host } = request.headers;
    if (!origin) return;
    let from: string;
    try {
      from = new URL(origin).host;
    } catch {
      throw new HttpError(403, "the request comes from another site");
    }
    if (from !== host) throw new HttpError(403, "the request comes from another site");
  };

  /** Pages send to the login page; other requests answer 401 or 403 (R15.7). */
  const require = (needed: Role) => async (request: FastifyRequest, reply: FastifyReply) => {
    const id = request.cookies[COOKIE];
    const session = id ? await deps.sessions.get(id) : null;
    if (!session) {
      if (request.method === "GET" && request.headers.accept?.includes("text/html")) return reply.redirect("/login");
      throw new HttpError(401, "log in first");
    }
    if (!atLeast(session.role, needed)) throw new HttpError(403, `this needs the ${needed} role`);
    if (request.method === "POST") {
      sameOrigin(request);
      if ((request.body as Record<string, string> | undefined)?.["_csrf"] !== session.csrf) {
        throw new HttpError(403, "the form expired: reload the page");
      }
    }
    sessions.set(request, session);
  };

  // Secure cookies everywhere except on this machine, where there is no HTTPS.
  const cookieOptions = (request: FastifyRequest) => ({
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: !["localhost", "127.0.0.1", "[::1]"].includes(request.hostname),
  });

  app.get("/assets/htmx.js", async (_request, reply) =>
    reply.type("text/javascript; charset=utf-8").header("cache-control", "max-age=3600").send(htmx),
  );
  app.get("/assets/style.css", async (_request, reply) =>
    reply.type("text/css; charset=utf-8").header("cache-control", "max-age=3600").send(style),
  );

  app.get("/login", async (_request, reply) => render(reply, "login", {}));

  app.post<{ Body: { email?: string; password?: string } }>("/login", async (request, reply) => {
    sameOrigin(request);
    const email = (request.body?.email ?? "").trim().toLowerCase().slice(0, 200);
    const password = (request.body?.password ?? "").slice(0, 200);
    const allowed =
      (await deps.limit(`login-ip:${request.ip}`, LOGIN_ATTEMPTS, LOGIN_WINDOW_SECONDS)) &&
      (await deps.limit(`login-email:${email}`, LOGIN_ATTEMPTS, LOGIN_WINDOW_SECONDS));
    if (!allowed) return render(reply.code(429), "login", { error: "Too many attempts. Wait a few minutes." });
    const user = await deps.store.findUser(email);
    const valid = await verifyPassword(user?.passwordHash ?? noUser, password);
    if (!user || !valid) return render(reply.code(401), "login", { error: "Wrong email or password." });

    // A new session on every login.
    const previous = request.cookies[COOKIE];
    if (previous) await deps.sessions.destroy(previous);
    const id = await deps.sessions.create({ userId: user.id, email: user.email, role: user.role });
    await deps.store.audit(user.email, "dashboard.login", user.id);
    return reply.setCookie(COOKIE, id, { ...cookieOptions(request), maxAge: SESSION_SECONDS }).redirect("/", 303);
  });

  app.post("/logout", { preHandler: require("viewer") }, async (request, reply) => {
    await deps.sessions.destroy(request.cookies[COOKIE]!);
    return reply.clearCookie(COOKIE, cookieOptions(request)).redirect("/login", 303);
  });

  const list = async (request: FastifyRequest, reply: FastifyReply, needsReview: boolean) => {
    const query = request.query as Record<string, string | undefined>;
    const filters: IncidentFilters = needsReview ? { needsReview } : {};
    for (const name of FILTERS) {
      const value = query[name];
      if (typeof value === "string" && value) filters[name] = value.slice(0, 60);
    }
    const incidents = await deps.store.listIncidents(filters);
    return render(reply, "incidents", { incidents, filters, review: needsReview, names: FILTERS }, sessions.get(request));
  };
  app.get("/", { preHandler: require("viewer") }, (request, reply) => list(request, reply, false));
  app.get("/review", { preHandler: require("triager") }, (request, reply) => list(request, reply, true));

  app.get<{ Params: { id: string } }>("/incidents/:id", { preHandler: require("viewer") }, async (request, reply) => {
    const session = sessions.get(request)!;
    const originals = atLeast(session.role, "triager");
    const incident = UUID.test(request.params.id) ? await deps.store.getIncidentDetail(request.params.id, originals) : null;
    if (!incident) throw new HttpError(404, "incident not found");
    if (originals) await deps.store.audit(session.email, "incident.viewed", incident.id);
    const approval = deps.profile();
    const services = approval.status === "approved" ? approval.profile.services.map((s) => s.id) : [];
    return render(reply, "incident", { incident, choices: { layers: LAYERS, services: [...services, "unknown"], priorities: PRIORITIES } }, session);
  });

  /** The current profile, to recompute with. */
  function assessment(): { assess: Assess; services: string[] } {
    const approval = deps.profile();
    if (approval.status !== "approved") throw new HttpError(503, "there is no approved system profile");
    const { profile } = approval;
    return {
      assess: (facts, forced) => reassess(facts, profile, forced as Priority | undefined),
      services: [...profile.services.map((s) => s.id), "unknown"],
    };
  }

  type Form = { Params: { id: string }; Body: Record<string, string | undefined> };
  const correction = (path: string, apply: (id: string, body: Form["Body"], actor: Actor) => Promise<string>) =>
    app.post<Form>(`/incidents/:id/${path}`, { preHandler: require("triager") }, async (request, reply) => {
      const { id } = request.params;
      if (!UUID.test(id)) throw new HttpError(404, "incident not found");
      const session = sessions.get(request)!;
      try {
        const next = await apply(id, request.body, { userId: session.userId, email: session.email });
        return reply.redirect(`/incidents/${next}`, 303);
      } catch (error) {
        if (error instanceof CorrectionError) throw new HttpError(409, error.message);
        throw error;
      }
    });

  correction("correct", async (id, body, actor) => {
    const { assess, services } = assessment();
    const choose = (value: string | undefined, allowed: string[]) => {
      if (!value) return undefined;
      if (!allowed.includes(value)) throw new HttpError(400, `"${value}" is not one of the choices`);
      return value;
    };
    const layer = choose(body["layer"], LAYERS);
    const serviceId = choose(body["service"], services);
    const priority = choose(body["priority"], PRIORITIES);
    const change = await deps.corrections.correct(
      id,
      { ...(layer ? { layer } : {}), ...(serviceId ? { serviceId } : {}), ...(priority ? { priority } : {}) },
      actor,
      assess,
    );
    if (change) await deps.queue.act(id, change);
    return id;
  });
  correction("confirm", async (id, _body, actor) => {
    await deps.corrections.confirm(id, actor);
    return id;
  });
  correction("split", async (id, body, actor) => {
    const reportId = body["report"] ?? "";
    if (!UUID.test(reportId)) throw new HttpError(400, "choose a report");
    const { incidentId, correctionId } = await deps.corrections.split(id, reportId, actor, assessment().assess);
    await deps.queue.act(id, correctionId);
    await deps.queue.act(incidentId);
    return incidentId;
  });
  correction("merge", async (id, body, actor) => {
    const into = (body["into"] ?? "").trim();
    if (!UUID.test(into)) throw new HttpError(400, "give the id of the incident to merge into");
    const { source, target } = await deps.corrections.merge(id, into, actor, assessment().assess);
    await deps.queue.act(id, source);
    await deps.queue.act(target, source);
    return target;
  });

  // The stored screenshots are not redacted, so they are for the same roles as the original text. They are
  // served from here: the bucket is private and, when bundled, not reachable from a browser.
  app.get<{ Params: { id: string } }>("/attachments/:id", { preHandler: require("triager") }, async (request, reply) => {
    const found = UUID.test(request.params.id) ? await deps.store.findAttachment(request.params.id) : null;
    if (!found) throw new HttpError(404, "attachment not found");
    const data = await deps.storage.get(found.storageKey);
    return reply.type(found.mime).send(Buffer.from(data));
  });

  app.get("/metrics", { preHandler: require("viewer") }, async (request, reply) =>
    render(reply, "metrics", { metrics: await deps.store.metrics() }, sessions.get(request)),
  );

  app.get("/dead", { preHandler: require("triager") }, async (request, reply) =>
    render(reply, "dead", { jobs: await deps.queue.deadJobs() }, sessions.get(request)),
  );

  app.post<{ Params: { id: string } }>("/dead/:id/retry", { preHandler: require("triager") }, async (request, reply) => {
    const { id } = request.params;
    if (!UUID.test(id) || !(await deps.store.requeue(id))) throw new HttpError(404, "there is no failed report with that id");
    await deps.queue.retry(id);
    await deps.store.audit(sessions.get(request)!.email, "report.retried", id);
    return reply.redirect("/dead", 303);
  });
}
