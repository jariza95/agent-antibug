import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseProfile, type ApprovalCheck } from "@antibug/core";
import { CorrectionError, hashPassword, type IncidentDetail, type IncidentFilters, type Role, type User } from "@antibug/db";
import { buildServer } from "../server";
import type { Session, SessionStore } from "./sessions";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const approval: ApprovalCheck = { status: "approved", profile: parsed.profile };
const PASSWORD = "correct horse battery";
const ID = "0190f3a2-0000-7000-8000-000000000000";
const HOSTILE = "<script>alert(1)</script>";

const incident = (originals: boolean): IncidentDetail => ({
  id: ID,
  title: HOSTILE,
  priority: "P1",
  layer: "backend",
  serviceId: "checkout-api",
  route: "human",
  status: "open",
  needsReview: true,
  reportCount: 1,
  createdAt: new Date("2026-01-01T10:00:00Z"),
  urgency: { explanation: "P1 because of reasons.", factors: [{ name: "severity", raw: 3, weight: 25, contribution: 25 }] },
  routing: { route: "human", ruleId: "human_p1", explanation: "The priority is P1." },
  github: { repo: "demo/shop", issue: 4 },
  evidence: { issues: [{ title: "TypeError", events: 2, usersAffected: 1, url: "javascript:alert(1)" }] },
  events: [{ type: "created", actor: "system", before: null, after: null, createdAt: new Date() }],
  feedback: [],
  reports: [
    {
      id: "r1",
      channel: "slack",
      language: "es",
      status: "triaged",
      flags: [],
      receivedAt: new Date(),
      textEn: "I cannot pay",
      original: originals ? { text: `No puedo pagar ${HOSTILE}`, reporter: "ana@example.org", followUps: [] } : null,
      attachments: [{ id: ID, status: "accepted", vision: { description: "An error page" }, rejectionReason: null }],
      extraction: { symptom: "Paying fails" },
      decisions: [{ purpose: "triage", question: "layer", answer: { choice: "backend" }, model: "m", latencyMs: 5 }],
    },
  ],
});

async function setup(options: { attempts?: number; fake?: boolean } = {}) {
  const passwordHash = await hashPassword(PASSWORD);
  const users = new Map<string, User>(
    (["viewer", "triager", "admin"] as Role[]).map((role) => [
      `${role}@example.com`,
      { id: role, email: `${role}@example.com`, passwordHash, role },
    ]),
  );
  const sessions = new Map<string, Session>();
  const filtersSeen: IncidentFilters[] = [];
  const retried: string[] = [];
  const acted: string[] = [];
  const audit: string[] = [];
  const tries = new Map<string, number>();
  let n = 0;
  const store: SessionStore = {
    create: async (user) => {
      const id = `s${++n}`;
      sessions.set(id, { ...user, csrf: `csrf-${id}` });
      return id;
    },
    get: async (id) => sessions.get(id) ?? null,
    destroy: async (id) => void sessions.delete(id),
  };
  const app = buildServer({
    dashboard: {
      sessions: store,
      fakeDecider: options.fake ?? false,
      limit: async (key, max) => {
        tries.set(key, (tries.get(key) ?? 0) + 1);
        return tries.get(key)! <= (options.attempts ?? max);
      },
      storage: { get: async () => new Uint8Array([1, 2, 3]) },
      queue: {
        deadJobs: async () => [{ reportId: ID, reason: HOSTILE }],
        retry: async (id) => void retried.push(id),
        act: async (id, change) => void acted.push(`act ${id} ${change ?? ""}`),
      },
      profile: () => approval,
      corrections: {
        correct: async (_id, patch, actor) => {
          acted.push(`correct ${JSON.stringify(patch)} ${actor.email}`);
          return "c1";
        },
        confirm: async () => void acted.push("confirm"),
        split: async () => {
          throw new CorrectionError("the only report of an incident cannot be split off");
        },
        merge: async (_from, into) => ({ source: "c2", target: into }),
      },
      store: {
        findUser: async (email) => users.get(email) ?? null,
        listIncidents: async (filters) => {
          filtersSeen.push(filters ?? {});
          return [incident(false)];
        },
        getIncidentDetail: async (id, originals) => (id === ID ? incident(originals) : null),
        findAttachment: async (id) => (id === ID ? { storageKey: "k", mime: "image/png" } : null),
        requeue: async (id) => id === ID,
        metrics: async () => ({
          triageSeconds: 42,
          byService: [[HOSTILE, 3]],
          byLayer: [["backend", 3]],
          byLanguage: [["es", 2]],
          byChannel: [["slack", 2]],
          precision: [{ field: "layer", right: 3, total: 4 }],
          pullRequests: 0,
        }),
        audit: async (actor, action) => void audit.push(`${actor} ${action}`),
      },
    },
  });

  const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url,
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      payload: new URLSearchParams(body).toString(),
    });

  async function login(role: Role) {
    const res = await form("/login", { email: `${role}@example.com`, password: PASSWORD });
    const cookie = res.cookies.find((c) => c.name === "antibug_session")!;
    const headers = { cookie: `antibug_session=${cookie.value}`, accept: "text/html" };
    return {
      cookie,
      csrf: `csrf-${cookie.value}`,
      get: (url: string) => app.inject({ method: "GET", url, headers }),
      post: (url: string, body: Record<string, string> = {}, extra: Record<string, string> = {}) =>
        form(url, body, { ...headers, ...extra }),
    };
  }
  return { app, form, login, sessions, filtersSeen, retried, acted, audit };
}

describe("logging in", () => {
  it("opens a session in an HttpOnly cookie", async () => {
    const { login, audit } = await setup();
    const { cookie } = await login("viewer");
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
    expect(audit).toContain("viewer@example.com dashboard.login");
  });

  it("answers the same for an unknown email and a wrong password, and limits attempts", async () => {
    const { form } = await setup({ attempts: 2 });
    const unknown = await form("/login", { email: "who@example.com", password: PASSWORD });
    const wrong = await form("/login", { email: "viewer@example.com", password: "nope" });
    expect([unknown.statusCode, wrong.statusCode]).toEqual([401, 401]);
    expect(unknown.body).toContain("Wrong email or password.");
    expect((await form("/login", { email: "viewer@example.com", password: PASSWORD })).statusCode).toBe(429);
  });

  it("refuses a login posted from another site", async () => {
    const { form, sessions } = await setup();
    const res = await form("/login", { email: "viewer@example.com", password: PASSWORD }, { origin: "https://evil.example" });
    expect(res.statusCode).toBe(403);
    expect(sessions.size).toBe(0);
  });
});

describe("access", () => {
  it.each(["/", "/review", `/incidents/${ID}`, `/attachments/${ID}`, "/dead"])("needs a session for %s", async (url) => {
    const { app } = await setup();
    const api = await app.inject({ method: "GET", url });
    expect(api.statusCode).toBe(401);
    expect(api.body).not.toContain("I cannot pay");
    const page = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
    expect(page.headers["location"]).toBe("/login");
  });

  it.each(["/review", `/attachments/${ID}`, "/dead"])("refuses %s to a viewer", async (url) => {
    const viewer = await (await setup()).login("viewer");
    expect((await viewer.get(url)).statusCode).toBe(403);
  });

  it("serves the screenshot to a triager", async () => {
    const triager = await (await setup()).login("triager");
    const res = await triager.get(`/attachments/${ID}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.rawPayload).toEqual(Buffer.from([1, 2, 3]));
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("shows the original text and the images only from triager up, and records it", async () => {
    const { login, audit } = await setup();
    const forViewer = (await (await login("viewer")).get(`/incidents/${ID}`)).body;
    expect(forViewer).toContain("I cannot pay");
    expect(forViewer).not.toContain("No puedo pagar");
    expect(forViewer).not.toContain("ana@example.org");
    expect(forViewer).not.toContain("<img");

    const forTriager = (await (await login("triager")).get(`/incidents/${ID}`)).body;
    expect(forTriager).toContain("No puedo pagar");
    expect(forTriager).toContain(`<img src="/attachments/${ID}"`);
    expect(audit).toContain("triager@example.com incident.viewed");
  });
});

describe("pages", () => {
  it("escapes what comes from reports and only links to web addresses", async () => {
    const admin = await (await setup()).login("admin");
    for (const url of ["/", `/incidents/${ID}`, "/dead"]) {
      const res = await admin.get(url);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(HOSTILE);
      expect(res.body).toContain("&lt;script&gt;");
      expect(res.body).not.toContain('href="javascript:');
      expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    }
  });

  it("passes the filters to the query", async () => {
    const { login, filtersSeen } = await setup();
    const triager = await login("triager");
    await triager.get("/?priority=P1&channel=slack&language=&unknown=x");
    await triager.get("/review");
    expect(filtersSeen).toEqual([{ priority: "P1", channel: "slack" }, { needsReview: true }]);
  });

  it("shows the metrics to any user, and the precision from what people checked", async () => {
    const viewer = await (await setup()).login("viewer");
    const res = await viewer.get("/metrics");
    expect(res.statusCode).toBe(200);
    for (const text of ["42 s", "75 %", "3 of 4", "slack", "No pull requests yet"]) expect(res.body).toContain(text);
    expect(res.body).not.toContain(HOSTILE);
  });

  it("warns when the Decider is fake", async () => {
    const viewer = await (await setup({ fake: true })).login("viewer");
    expect((await viewer.get("/")).body).toContain("DECIDER_ENGINE=fake");
  });

  it("answers 404 for what does not exist", async () => {
    const triager = await (await setup()).login("triager");
    expect((await triager.get("/incidents/nope")).statusCode).toBe(404);
    expect((await triager.get("/attachments/nope")).statusCode).toBe(404);
  });
});

describe("forms", () => {
  it("retries a failed report only with the token of the session, from this site", async () => {
    const { login, retried } = await setup();
    const triager = await login("triager");
    expect((await triager.post(`/dead/${ID}/retry`)).statusCode).toBe(403);
    expect((await triager.post(`/dead/${ID}/retry`, { _csrf: "other" })).statusCode).toBe(403);
    expect((await triager.post(`/dead/${ID}/retry`, { _csrf: triager.csrf }, { origin: "https://evil.example" })).statusCode).toBe(403);
    expect(retried).toEqual([]);
    expect((await triager.post(`/dead/${ID}/retry`, { _csrf: triager.csrf })).statusCode).toBe(303);
    expect(retried).toEqual([ID]);
  });

  it("corrects an incident and syncs it, only for triagers and with known values", async () => {
    const { login, acted } = await setup();
    const viewer = await login("viewer");
    expect((await viewer.post(`/incidents/${ID}/correct`, { _csrf: viewer.csrf, layer: "database" })).statusCode).toBe(403);
    expect((await viewer.get(`/incidents/${ID}`)).body).not.toContain("Correct this incident");

    const triager = await login("triager");
    expect((await triager.get(`/incidents/${ID}`)).body).toContain("Correct this incident");
    expect((await triager.post(`/incidents/${ID}/correct`, { _csrf: triager.csrf, service: "billing" })).statusCode).toBe(400);
    expect((await triager.post(`/incidents/${ID}/correct`, { layer: "database" })).statusCode).toBe(403);
    expect(acted).toEqual([]);

    const res = await triager.post(`/incidents/${ID}/correct`, { _csrf: triager.csrf, layer: "database", service: "orders-db" });
    expect(res.statusCode).toBe(303);
    expect(acted).toEqual([`correct {"layer":"database","serviceId":"orders-db"} triager@example.com`, `act ${ID} c1`]);
  });

  it("merges, confirms and explains why a split is not possible", async () => {
    const { login, acted } = await setup();
    const triager = await login("triager");
    const other = "0190f3a2-0000-7000-8000-000000000001";
    expect((await triager.post(`/incidents/${ID}/merge`, { _csrf: triager.csrf, into: "x" })).statusCode).toBe(400);
    const merged = await triager.post(`/incidents/${ID}/merge`, { _csrf: triager.csrf, into: other });
    expect(merged.headers["location"]).toBe(`/incidents/${other}`);
    await triager.post(`/incidents/${ID}/confirm`, { _csrf: triager.csrf });
    expect(acted).toEqual([`act ${ID} c2`, `act ${other} c2`, "confirm"]);
    const split = await triager.post(`/incidents/${ID}/split`, { _csrf: triager.csrf, report: ID });
    expect(split.statusCode).toBe(409);
    expect(split.body).toContain("cannot be split off");
  });

  it("logs out", async () => {
    const { login, sessions } = await setup();
    const viewer = await login("viewer");
    await viewer.post("/logout", { _csrf: viewer.csrf });
    expect(sessions.size).toBe(0);
    expect((await viewer.get("/")).statusCode).toBe(302);
  });
});
