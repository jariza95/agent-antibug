import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildIssue, codeBlock, repositoryFor, type IssueInput } from "./issue";
import { parseProfile } from "./profile/parse";
import { computeUrgency } from "./urgency";

const parsed = parseProfile(
  readFileSync(fileURLToPath(new URL("../../../examples/demo-shop/system-profile.yaml", import.meta.url)), "utf8"),
);
if (!parsed.ok) throw new Error("the demo profile must be valid");
const profile = parsed.profile;

const input: IssueInput = {
  incidentId: "0190f3a2-0000-7000-8000-000000000000",
  title: "Paying fails with\nerror 500",
  serviceId: "checkout-api",
  layer: "backend",
  urgency: computeUrgency(
    { serviceId: "checkout-api", severity: { level: 3, label: "critical" }, blocked: [1], frustration: [1], reportCount: 1 },
    profile,
  ),
  route: { route: "human", ruleId: "human_p1", explanation: "The priority is P1." },
  extraction: {
    symptom: "Paying fails with error 500",
    expected: "To pay",
    actual: "Error 500",
    steps: ["Add a coupon", "Press pay"],
    environment: { browser: "Firefox", os: null, device: null, appVersion: null },
    errorMessages: ["Error 500: Internal server error"],
  },
  screenshots: ["A checkout page with an error banner"],
  evidence: null,
  flags: [],
  reportCount: 1,
  needsReview: false,
};

/** What GitHub renders as Markdown: everything outside code blocks. */
const rendered = (body: string) => body.replace(/^(`{3,})text\n[\s\S]*?\n\1$/gm, "");

describe("buildIssue", () => {
  it("writes the summary, priority, route and links, with labels and owners", () => {
    const issue = buildIssue(input, profile);
    expect(issue).toMatchObject({
      repo: "demo/demo-shop",
      title: "Paying fails with error 500",
      labels: ["antibug", "layer:backend", "service:checkout-api", `priority:${input.urgency.priority}`],
      assignees: [],
      marker: `<!-- antibug:incident:${input.incidentId} -->`,
    });
    for (const text of [
      issue.marker,
      "## Summary",
      "1. Add a coupon",
      "browser: Firefox",
      "Error 500: Internal server error",
      "A checkout page with an error banner",
      input.urgency.explanation,
      "`human` (rule `human_p1`): The priority is P1.",
      "- Owners: @demo/payments",
      `http://localhost:8080/incidents/${input.incidentId}`,
    ]) {
      expect(issue.body).toContain(text);
    }
    expect(issue.body).not.toContain("Low confidence");
  });

  it("assigns users, and mentions teams, which GitHub cannot assign", () => {
    const services = profile.services.map((s) => (s.id === "checkout-api" ? { ...s, owners: ["@ana", "@demo/payments"] } : s));
    const issue = buildIssue(input, { ...profile, services });
    expect(issue.assignees).toEqual(["ana"]);
    expect(issue.body).toContain("- Owners: @ana @demo/payments");
  });

  it("keeps what a reporter wrote inside code blocks", () => {
    const hostile = "```\n@everyone ![x](https://evil.example/p.png) <img src=y> closes #1 [link](https://evil.example)";
    const issue = buildIssue(
      { ...input, extraction: { ...input.extraction!, symptom: hostile, steps: [hostile] }, screenshots: [hostile] },
      profile,
    );
    const visible = rendered(issue.body);
    for (const text of ["@everyone", "evil.example", "<img", "closes #1"]) expect(visible).not.toContain(text);
  });

  it("lists the production errors with their links, and only web links", () => {
    const found = { id: "1", title: "TypeError `x` @ana", errorType: null, events: 12, usersAffected: 3, firstSeen: "", lastSeen: "" };
    const issue = buildIssue(
      {
        ...input,
        evidence: {
          provider: "sentry",
          status: "ok",
          events: 24,
          errorRate: 0.7,
          windowMinutes: 60,
          issues: [{ ...found, url: "https://sentry.io/issues/1/" }, { ...found, id: "2", url: "javascript:alert(1)" }],
        },
      },
      profile,
    );
    expect(issue.body).toContain("## Production errors");
    expect(issue.body).toContain("TypeError `x` @ana (12 events, 3 users)");
    expect(issue.body).toContain("- https://sentry.io/issues/1/");
    expect(issue.body).not.toContain("javascript:");
    expect(rendered(issue.body)).not.toContain("@ana");
  });

  it("removes secrets that reached the text", () => {
    const issue = buildIssue(
      { ...input, title: "token=abcdef123456", extraction: { ...input.extraction!, errorMessages: ["redis://:hunter2secret@redis"] } },
      profile,
    );
    expect(`${issue.title} ${issue.body}`).not.toMatch(/abcdef123456|hunter2secret/);
  });

  it("handles a report that could not be summarized, for an unknown service", () => {
    const issue = buildIssue(
      { ...input, serviceId: "unknown", layer: "unknown", extraction: null, screenshots: [], needsReview: true, flags: ["extraction_failed"] },
      profile,
    );
    expect(issue.body).toContain("No summary could be extracted");
    expect(issue.body).toContain("Low confidence");
    expect(issue.body).toContain("Flags: extraction_failed");
    expect(issue.assignees).toEqual([]);
    expect(issue.repo).toBe(repositoryFor(profile, "unknown"));
  });
});

describe("codeBlock", () => {
  it("uses a fence longer than any in the text", () => {
    expect(codeBlock("a ```` b")).toBe("`````text\na ```` b\n`````");
    expect(codeBlock("plain")).toBe("```text\nplain\n```");
  });
});
