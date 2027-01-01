import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { channelRegistry, type ChannelAdapter } from "@antibug/channels";
import { computeUrgency, parseProfile, type IssueContent, type Route } from "@antibug/core";
import type { IncidentActions, Resolution } from "@antibug/db";
import type { OutboxJob } from "@antibug/integrations";
import { runIncidentActions, type ActionDeps } from "./actions";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

interface Options {
  incident?: Partial<IncidentActions>;
  noTracker?: boolean;
  noChannel?: boolean;
  resolution?: Resolution;
}

function setup(route: Route, options: Options = {}) {
  const sent: OutboxJob[] = [];
  const fixes: string[] = [];
  const opened: IssueContent[] = [];
  const recorded: string[] = [];
  const logs: string[] = [];
  const updated: string[] = [];
  const incident: IncidentActions = {
    incidentId: "i1",
    reportId: "r1",
    title: "The shop is down",
    serviceId: "checkout-api",
    layer: "server_outage",
    urgency: computeUrgency(
      { serviceId: "checkout-api", severity: { level: 3, label: "critical" }, blocked: [1], frustration: [], reportCount: 1 },
      profile,
    ),
    route: { route, ruleId: "rule", explanation: "The layer is server_outage." },
    extraction: null,
    screenshots: [],
    evidence: null,
    flags: [],
    reportCount: 1,
    needsReview: false,
    paged: false,
    status: "open",
    issue: null,
    pending: [],
    corrections: [],
    ...options.incident,
  };
  const deps: ActionDeps = {
    store: {
      getIncidentActions: async () => incident,
      recordPage: async () => void recorded.push("page"),
      recordIssue: async (_id, issue, covered = []) => void recorded.push([`issue ${issue.number}`, ...covered].join(" ")),
      recordComment: async (_id, reportId) => void recorded.push(`comment ${reportId}`),
      getResolution: async () => options.resolution ?? null,
      markNotificationQueued: async (id) => void recorded.push(`queued ${id}`),
      saveKnowledge: async (_id, knowledge) => void recorded.push(`knowledge ${knowledge.workaround} ${knowledge.prUrl}`),
    },
    queue: { notify: async (job) => void sent.push(job), fix: async (id) => void fixes.push(id) },
    channels: channelRegistry(options.noChannel ? [] : [{ kind: "slack" } as ChannelAdapter]),
    translate: async (english, language) => `[${language}] ${english}`,
    learn: async (bug) => ({
      symptom: bug.symptom,
      rootCause: null,
      fixSummary: bug.pullRequests[0]?.title ?? null,
      workaround: bug.comments[0] ?? null,
    }),
    tracker: options.noTracker
      ? null
      : {
          updateIssue: async (ref, comment) =>
            void updated.push(`#${ref.number} ${comment.labels.join(",")} ${comment.marker}${comment.reopen ? " reopen" : ""}`),
          readResolution: async () => ({ pullRequests: [{ title: "Fix the total", body: "" }], comments: ["Reload the page."] }),
          upsertIssue: async (issue) => {
            opened.push(issue);
            return { repo: issue.repo, number: 5, url: "u" };
          },
        },
    log: (_level, message) => void logs.push(message),
  };
  return { run: () => runIncidentActions("i1", profile, deps), sent, fixes, opened, recorded, updated, logs };
}

describe("runIncidentActions", () => {
  it("pages the team and opens the issue", async () => {
    const { run, sent, opened, recorded, fixes } = setup("page");
    await run();
    expect(sent).toEqual([
      { reportId: "r1", kind: "page", channel: profile.routing.pageChannel, text: expect.stringContaining("Owners: @demo/payments") },
    ]);
    expect(sent[0]!.text).toMatch(/^\[P[01]\] The shop is down\n/);
    expect(opened).toHaveLength(1);
    expect(recorded).toEqual(["page", "issue 5"]);
    expect(fixes).toEqual([]);
  });

  it("opens only the issue for a case for a person", async () => {
    const { run, sent, fixes, recorded } = setup("human");
    await run();
    expect(sent).toEqual([]);
    expect(fixes).toEqual([]);
    expect(recorded).toEqual(["issue 5"]);
  });

  it("also queues the fix for the AI, once there is an issue to link to", async () => {
    const { run, fixes, recorded } = setup("ai_fix");
    await run();
    expect(fixes).toEqual(["i1"]);
    expect(recorded).toEqual(["issue 5"]);

    const without = setup("ai_fix", { noTracker: true });
    await without.run();
    expect(without.fixes).toEqual([]);
  });

  it("does not repeat what was already done", async () => {
    const { run, sent, opened, updated } = setup("page", { incident: { paged: true, issue: { repo: "a/b", number: 3 } } });
    await run();
    expect(sent).toEqual([]);
    expect(opened).toEqual([]);
    expect(updated).toEqual([]);
  });

  const joined = { reportId: "r2", symptom: "Same here", errorMessages: [] };

  it("comments on the existing issue for each report that joined", async () => {
    const { run, updated, recorded, opened } = setup("human", { incident: { issue: { repo: "a/b", number: 3 }, pending: [joined] } });
    await run();
    expect(opened).toEqual([]);
    expect(updated).toEqual([expect.stringMatching(/^#3 priority:P\d <!-- antibug:report:r2 -->$/)]);
    expect(recorded).toEqual(["comment r2"]);
  });

  it("puts a correction on the issue with the labels it changes", async () => {
    const corrections = [{ correctionId: "c1", changes: ["Layer: database instead of server_outage."] }];
    const { run, updated, recorded } = setup("human", { incident: { issue: { repo: "a/b", number: 3 }, corrections } });
    await run();
    expect(updated).toEqual([
      expect.stringMatching(/^#3 layer:server_outage,service:checkout-api,priority:P\d <!-- antibug:correction:c1 -->$/),
    ]);
    expect(recorded).toEqual(["comment c1"]);
  });

  it("counts the joined reports in an issue that is only now created", async () => {
    const { run, updated, recorded } = setup("human", { incident: { pending: [joined] } });
    await run();
    expect(updated).toEqual([]);
    expect(recorded).toEqual(["issue 5 r2"]);
  });

  it("works without GitHub, and says when nobody could be paged", async () => {
    const { run, opened, logs, recorded } = setup("page", { noTracker: true, noChannel: true });
    await run();
    expect(opened).toEqual([]);
    expect(recorded).toEqual([]);
    expect(logs[0]).toContain("nobody was paged");
  });
});

describe("a resolved incident", () => {
  const resolution: Resolution = {
    incidentId: "i1",
    title: "The shop is down",
    symptom: "Paying fails",
    errorMessages: [],
    resolvedAt: "2026-01-01T00:00:00.000Z",
    issue: { repo: "a/b", number: 3 },
    pullRequests: [{ repo: "a/b", number: 4, url: "https://github.com/a/b/pull/4" }],
    notifications: [
      { id: "n1", reportId: "r2", language: "es", channelKind: "slack" },
      { id: "n2", reportId: "r3", language: "en", channelKind: "slack" },
      { id: "n3", reportId: "r4", language: "en", channelKind: "discord" },
    ],
    needsKnowledge: true,
  };
  const incident = { status: "resolved", issue: { repo: "a/b", number: 3 } };

  it("tells each reporter in their language and keeps what was learnt", async () => {
    const { run, sent, recorded, opened, fixes } = setup("page", { incident, resolution });
    await run();
    expect(sent.map((job) => [job.reportId, job.kind, job.text.slice(0, 8)])).toEqual([
      ["r2", "resolved", "[es] The"],
      ["r3", "resolved", "The prob"],
    ]);
    // Nothing can be sent to Discord yet: that one stays pending. Nobody is paged.
    expect(recorded).toEqual(["queued n1", "queued n2", "knowledge Reload the page. https://github.com/a/b/pull/4"]);
    expect(opened).toEqual([]);
    expect(fixes).toEqual([]);
  });

  it("opens no issue for one that never had it", async () => {
    const { run, opened } = setup("human", { incident: { status: "resolved" }, resolution: { ...resolution, needsKnowledge: false } });
    await run();
    expect(opened).toEqual([]);
  });
});

describe("an incident that came back", () => {
  it("reopens the issue with the report that brought it", async () => {
    const pending = [{ reportId: "r2", symptom: "Again", errorMessages: [], regression: true }];
    const { run, updated } = setup("human", { incident: { status: "regressed", issue: { repo: "a/b", number: 3 }, pending } });
    await run();
    expect(updated).toEqual([expect.stringMatching(/^#3 priority:P\d <!-- antibug:report:r2 --> reopen$/)]);
  });
});
