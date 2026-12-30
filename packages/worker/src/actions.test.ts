import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { channelRegistry, type ChannelAdapter } from "@antibug/channels";
import { computeUrgency, parseProfile, type IssueContent, type Route } from "@antibug/core";
import type { IncidentActions } from "@antibug/db";
import type { OutboxJob } from "@antibug/integrations";
import { runIncidentActions, type ActionDeps } from "./actions";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

function setup(route: Route, options: { incident?: Partial<IncidentActions>; noTracker?: boolean; noChannel?: boolean } = {}) {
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
    },
    queue: { notify: async (job) => void sent.push(job), fix: async (id) => void fixes.push(id) },
    channels: channelRegistry(options.noChannel ? [] : [{ kind: "slack" } as ChannelAdapter]),
    tracker: options.noTracker
      ? null
      : {
          updateIssue: async (ref, comment) => void updated.push(`#${ref.number} ${comment.labels.join(",")} ${comment.marker}`),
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

  it("also queues the fix for the AI", async () => {
    const { run, fixes, recorded } = setup("ai_fix");
    await run();
    expect(fixes).toEqual(["i1"]);
    expect(recorded).toEqual(["issue 5"]);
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
