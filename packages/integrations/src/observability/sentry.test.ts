import { describe, expect, it } from "vitest";
import { errorRate, type ServiceProfile } from "@antibug/core";
import { createObservabilityProvider, SentryProvider } from "./sentry";

const service = {
  id: "checkout-api",
  sentry: { project: "demo-api", tags: { module: 'check"out' } },
} as unknown as ServiceProfile;

/** An answer in the shape of Sentry's "List an Organization's Issues". */
const issue = (id: string, count: string, type = "TypeError") => ({
  id,
  title: `${type}: cannot read coupon`,
  count,
  userCount: 3,
  firstSeen: "2026-01-01T10:00:00Z",
  lastSeen: "2026-01-01T10:30:00Z",
  permalink: `https://acme.sentry.io/issues/${id}/`,
  metadata: { type },
});

function sentry(status: number, body: unknown) {
  const requests: { url: URL; authorization: string | null }[] = [];
  const fake = (async (input: string | URL, init?: RequestInit) => {
    requests.push({ url: new URL(input), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { requests, provider: new SentryProvider({ token: "secret-token", organization: "acme", fetch: fake }) };
}

const query = { service, around: new Date("2026-01-01T11:00:00Z"), windowMinutes: 60, cap: 100 };

describe("SentryProvider", () => {
  it("asks for the unresolved issues of the project and tags around the time of the report", async () => {
    const { provider, requests } = sentry(200, []);
    await provider.findEvidence(query);
    const { url, authorization } = requests[0]!;
    expect(url.origin + url.pathname).toBe("https://sentry.io/api/0/organizations/acme/issues/");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      project: "demo-api",
      query: 'is:unresolved module:"checkout"',
      start: "2026-01-01T10:00:00.000Z",
      end: "2026-01-01T11:05:00.000Z",
      sort: "freq",
    });
    expect(authorization).toBe("Bearer secret-token");
  });

  it("adds up the events and keeps the five most frequent issues", async () => {
    const found = ["1", "2", "3", "4", "5", "6"].map((id) => issue(id, id));
    const evidence = await sentry(200, found).provider.findEvidence(query);
    expect(evidence).toMatchObject({ provider: "sentry", status: "ok", events: 21, errorRate: errorRate(21, 100), windowMinutes: 60 });
    expect(evidence.issues.map((i) => i.id)).toEqual(["6", "5", "4", "3", "2"]);
    expect(evidence.issues[0]).toEqual({
      id: "6",
      title: "TypeError: cannot read coupon",
      errorType: "TypeError",
      events: 6,
      usersAffected: 3,
      firstSeen: "2026-01-01T10:00:00Z",
      lastSeen: "2026-01-01T10:30:00Z",
      url: "https://acme.sentry.io/issues/6/",
    });
  });

  it("says when a service has nothing mapped, without calling Sentry", async () => {
    const { provider, requests } = sentry(200, []);
    const evidence = await provider.findEvidence({ ...query, service: { id: "queue" } as ServiceProfile });
    expect(evidence).toMatchObject({ status: "not_configured", errorRate: 0 });
    expect(requests).toEqual([]);
  });

  it("rejects when Sentry fails or answers something else", async () => {
    await expect(sentry(500, {}).provider.findEvidence(query)).rejects.toThrow("Sentry responded 500");
    await expect(sentry(200, { detail: "x" }).provider.findEvidence(query)).rejects.toThrow();
  });

  it("is optional, but needs both settings", () => {
    expect(createObservabilityProvider({})).toBeNull();
    expect(() => createObservabilityProvider({ SENTRY_ORG: "acme" })).toThrow(/both/);
    expect(createObservabilityProvider({ SENTRY_ORG: "acme", SENTRY_AUTH_TOKEN: "t" })!.name).toBe("sentry");
  });
});

describe("errorRate", () => {
  it("grows from 0 to 1 and stops at the cap", () => {
    expect(errorRate(0, 100)).toBe(0);
    expect(errorRate(10, 100)).toBeGreaterThan(errorRate(1, 100));
    expect(errorRate(100, 100)).toBe(1);
    expect(errorRate(5000, 100)).toBe(1);
  });
});
