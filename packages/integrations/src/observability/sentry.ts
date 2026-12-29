/** Production errors from Sentry's API (R10.1 and R10.2). Needs a token with `event:read`. */
import { z } from "zod";
import { errorRate, type ObservabilityEvidence, type ServiceProfile } from "@antibug/core";

export interface EvidenceQuery {
  service: ServiceProfile;
  /** When the report arrived. */
  around: Date;
  windowMinutes: number;
  /** Events from which the volume counts as the highest. */
  cap: number;
}

export interface ObservabilityProvider {
  readonly name: string;
  /** Rejects if the provider cannot be reached. */
  findEvidence(query: EvidenceQuery): Promise<ObservabilityEvidence>;
}

export interface SentryOptions {
  token: string;
  organization: string;
  /** For self-hosted Sentry. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 10_000;
/** Errors can show up shortly after the report that mentions them. */
const AFTER_MS = 5 * 60_000;
const MAX_ISSUES = 25;
const SHOWN_ISSUES = 5;

const IssuesSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    count: z.coerce.number().int().min(0),
    userCount: z.number().int().min(0).default(0),
    firstSeen: z.string().nullable().default(null),
    lastSeen: z.string().nullable().default(null),
    permalink: z.string(),
    metadata: z.object({ type: z.string().optional() }).default({}),
  }),
);

/** `tag:"value"` terms, with nothing that could end the quotes. */
const tagTerms = (tags: Record<string, string> = {}) =>
  Object.entries(tags).map(([key, value]) => `${key.replace(/[^\w.:-]/g, "")}:"${value.replace(/["\\]/g, "")}"`);

export class SentryProvider implements ObservabilityProvider {
  readonly name = "sentry";
  private readonly fetch: typeof fetch;

  constructor(private readonly options: SentryOptions) {
    this.fetch = options.fetch ?? fetch;
  }

  async findEvidence({ service, around, windowMinutes, cap }: EvidenceQuery): Promise<ObservabilityEvidence> {
    const empty = { provider: this.name, issues: [], events: 0, errorRate: 0, windowMinutes };
    if (!service.sentry) return { ...empty, status: "not_configured" };

    const base = (this.options.baseUrl || "https://sentry.io").replace(/\/+$/, "");
    const url = new URL(`${base}/api/0/organizations/${encodeURIComponent(this.options.organization)}/issues/`);
    url.searchParams.set("project", service.sentry.project);
    url.searchParams.set("query", ["is:unresolved", ...tagTerms(service.sentry.tags)].join(" "));
    url.searchParams.set("start", new Date(around.getTime() - windowMinutes * 60_000).toISOString());
    url.searchParams.set("end", new Date(around.getTime() + AFTER_MS).toISOString());
    url.searchParams.set("sort", "freq");
    url.searchParams.set("limit", String(MAX_ISSUES));

    const response = await this.fetch(url, {
      headers: { authorization: `Bearer ${this.options.token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Sentry responded ${response.status}`);
    }
    const found = IssuesSchema.parse(await response.json()).sort((a, b) => b.count - a.count);
    const events = found.reduce((sum, issue) => sum + issue.count, 0);
    return {
      ...empty,
      status: "ok",
      events,
      errorRate: errorRate(events, cap),
      issues: found.slice(0, SHOWN_ISSUES).map((issue) => ({
        id: issue.id,
        title: issue.title,
        errorType: issue.metadata.type ?? null,
        events: issue.count,
        usersAffected: issue.userCount,
        firstSeen: issue.firstSeen ?? "",
        lastSeen: issue.lastSeen ?? "",
        url: issue.permalink,
      })),
    };
  }
}

/** `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` and `SENTRY_URL`; `null` if Sentry is not configured. */
export function createObservabilityProvider(env: NodeJS.ProcessEnv): ObservabilityProvider | null {
  const token = env["SENTRY_AUTH_TOKEN"];
  const organization = env["SENTRY_ORG"];
  if (!token && !organization) return null;
  if (!token || !organization) throw new Error("set both SENTRY_AUTH_TOKEN and SENTRY_ORG, or neither");
  return new SentryProvider({ token, organization, ...(env["SENTRY_URL"] ? { baseUrl: env["SENTRY_URL"] } : {}) });
}
