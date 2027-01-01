/**
 * The text of a GitHub issue (R11.1 to R11.4). Everything that comes from a report is already free
 * of personal data, and goes inside code blocks: nothing in it can mention people, embed images,
 * link or be read as HTML.
 */
import type { ObservabilityEvidence } from "./models/evidence";
import type { Extraction } from "./models/triage";
import { scrubSecrets } from "./logging";
import type { SystemProfile } from "./profile/schema";
import type { RoutingDecision } from "./routing";
import type { UrgencyResult } from "./urgency";

export interface IssueInput {
  incidentId: string;
  title: string;
  serviceId: string;
  layer: string;
  urgency: UrgencyResult;
  route: RoutingDecision;
  extraction: Extraction | null;
  /** What was read in each screenshot. */
  screenshots: string[];
  /** Already without personal data. */
  evidence: ObservabilityEvidence | null;
  flags: string[];
  reportCount: number;
  needsReview: boolean;
}

export interface IssueContent {
  /** `owner/name`. */
  repo: string;
  title: string;
  body: string;
  labels: string[];
  /** GitHub user logins; teams cannot be assigned. */
  assignees: string[];
  /** Hidden in the body, to find the issue again instead of opening a second one. */
  marker: string;
}

const MAX_TITLE = 200;
const MAX_BLOCK = 4000;
/** GitHub's limit for a label name. */
const MAX_LABEL = 50;

/** A code block that its content cannot close. */
export function codeBlock(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text.slice(0, MAX_BLOCK)}\n${fence}`;
}

const list = (items: readonly string[]) => items.map((item, i) => `${i + 1}. ${item}`).join("\n");

/** The repository of the service; for an unknown one, the repository most services live in. */
export function repositoryFor(profile: SystemProfile, serviceId: string): string {
  const own = profile.services.find((s) => s.id === serviceId);
  if (own) return own.repo.fullName;
  const counts = new Map<string, number>();
  for (const service of profile.services) counts.set(service.repo.fullName, (counts.get(service.repo.fullName) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]![0];
}

export function buildIssue(input: IssueInput, profile: SystemProfile): IssueContent {
  const { extraction, urgency, route } = input;
  const service = profile.services.find((s) => s.id === input.serviceId);
  const owners = service?.owners ?? [];
  const marker = `<!-- antibug:incident:${input.incidentId} -->`;
  const sections: string[] = [marker];
  const section = (heading: string, content: string) => sections.push(`## ${heading}\n\n${content}`);

  if (extraction) {
    const summary = [
      `Symptom: ${extraction.symptom}`,
      extraction.expected && `Expected: ${extraction.expected}`,
      extraction.actual && `Actual: ${extraction.actual}`,
    ].filter(Boolean);
    section("Summary", codeBlock(summary.join("\n")));
    if (extraction.steps.length > 0) section("Steps", codeBlock(list(extraction.steps)));
    const environment = Object.entries(extraction.environment).filter(([, v]) => v);
    if (environment.length > 0) section("Environment", codeBlock(environment.map(([k, v]) => `${k}: ${v}`).join("\n")));
    if (extraction.errorMessages.length > 0) section("Error messages", codeBlock(extraction.errorMessages.join("\n")));
  } else {
    section("Summary", "No summary could be extracted from the report.");
  }
  if (input.screenshots.length > 0) {
    section("Screenshots", `The images are not uploaded to GitHub. They show:\n\n${codeBlock(list(input.screenshots))}`);
  }
  const errors = input.evidence?.issues ?? [];
  if (errors.length > 0) {
    const found = errors.map((e) => `${e.title} (${e.events} events, ${e.usersAffected} users)`);
    // Only web links, so that nothing else can hide behind one.
    const links = errors.filter((e) => /^https?:\/\/[^\s<>()]+$/.test(e.url)).map((e) => `- ${e.url}`);
    section("Production errors", [codeBlock(list(found)), ...(links.length ? [links.join("\n")] : [])].join("\n\n"));
  }
  section("Priority", urgency.explanation);
  section("Routing", `\`${route.route}\` (rule \`${route.ruleId}\`): ${route.explanation}`);

  const details = [
    `- Service: ${service ? `${service.name} (\`${service.id}\`)` : "unknown"}`,
    `- Layer: ${input.layer}`,
    `- Reports: ${input.reportCount}`,
    owners.length > 0 && `- Owners: ${owners.join(" ")}`,
    input.needsReview && "- **Low confidence: check the classification.**",
    input.flags.length > 0 && `- Flags: ${input.flags.join(", ")}`,
    `- [Details](${profile.project.dashboardUrl.replace(/\/+$/, "")}/incidents/${input.incidentId})`,
  ].filter(Boolean);
  section("Incident", details.join("\n"));

  return {
    repo: repositoryFor(profile, input.serviceId),
    title: scrubSecrets(input.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE)),
    body: scrubSecrets(sections.join("\n\n")),
    labels: ["antibug", `layer:${input.layer}`, `service:${input.serviceId}`, `priority:${urgency.priority}`].map((label) =>
      label.slice(0, MAX_LABEL),
    ),
    assignees: owners.filter((owner) => !owner.includes("/")).map((owner) => owner.slice(1)),
    marker,
  };
}

export interface CommentInput {
  incidentId: string;
  reportId: string;
  reportCount: number;
  symptom: string | null;
  errorMessages: string[];
  urgency: UrgencyResult;
  /** The incident had been resolved. */
  regression?: boolean;
}

export interface CommentContent {
  body: string;
  /** Hidden in the body, so that a retry does not comment twice. */
  marker: string;
  /** Each replaces the label of the issue with the same prefix, such as `priority:`. */
  labels: string[];
  /** Opens the issue again if it is closed. */
  reopen?: boolean;
}

/** Added to the issue when another report joins the incident (R11.5). */
export function buildComment(input: CommentInput): CommentContent {
  const marker = `<!-- antibug:report:${input.reportId} -->`;
  const facts = [input.symptom && `Symptom: ${input.symptom}`, ...input.errorMessages].filter(Boolean).join("\n");
  const body = [
    marker,
    input.regression
      ? `This problem was resolved and has been reported again (${input.reportCount} reports in total).`
      : `Another report of this incident (${input.reportCount} in total).`,
    ...(facts ? [codeBlock(facts)] : []),
    input.urgency.explanation,
  ].join("\n\n");
  const labels = [`priority:${input.urgency.priority}`];
  return { marker, body: scrubSecrets(body), labels, ...(input.regression ? { reopen: true } : {}) };
}

/** Added to the issue when a person corrects the incident (R15.5). */
export function buildCorrectionComment(input: {
  correctionId: string;
  /** One line per change, written by the system. */
  changes: string[];
  serviceId: string;
  layer: string;
  urgency: UrgencyResult;
}): CommentContent {
  const marker = `<!-- antibug:correction:${input.correctionId} -->`;
  const body = [marker, "A person corrected this incident.", input.changes.map((c) => `- ${c}`).join("\n"), input.urgency.explanation].join(
    "\n\n",
  );
  const labels = [`layer:${input.layer}`, `service:${input.serviceId}`, `priority:${input.urgency.priority}`].map((l) => l.slice(0, MAX_LABEL));
  return { marker, body: scrubSecrets(body), labels };
}

export interface PullRequestInput {
  incidentId: string;
  title: string;
  issue: { repo: string; number: number };
  /** Repository of the Pull Request. */
  repo: string;
  /** Written by the language model. */
  reasoning: string;
  risks: string[];
  files: string[];
  newTests: string[];
}

/**
 * The text of a draft Pull Request of the fix agent (R12.5). What the model wrote goes in code
 * blocks, so that it cannot mention people or close other issues. The closing line is the one that
 * resolves the incident when somebody merges it (R14.1).
 */
export function buildPullRequest(input: PullRequestInput): { title: string; body: string; marker: string } {
  const marker = `<!-- antibug:fix:${input.incidentId} -->`;
  const same = input.issue.repo.toLowerCase() === input.repo.toLowerCase();
  const section = (heading: string, content: string) => `## ${heading}\n\n${content}`;
  const body = [
    marker,
    "**An AI wrote this change. Review it before marking it as ready.**",
    `Fixes ${same ? "" : input.issue.repo}#${input.issue.number}`,
    section("What was wrong and how it was fixed", codeBlock(input.reasoning || "No explanation was given.")),
    ...(input.risks.length ? [section("Risks", codeBlock(list(input.risks)))] : []),
    section("Files", codeBlock(input.files.join("\n"))),
    section(
      "Tests",
      `The test command passed before the change. The new or changed tests fail without the fix and pass with it:\n\n${codeBlock(input.newTests.join("\n"))}`,
    ),
  ].join("\n\n");
  const title = `fix: ${input.title.replace(/\s+/g, " ").trim()}`.slice(0, MAX_TITLE);
  return { marker, title: scrubSecrets(title), body: scrubSecrets(body) };
}

/** Added to the issue when an attempt to fix it ends (R12.6). */
export function buildFixComment(input: { attemptId: string; pullRequest?: string; reason: string }): CommentContent {
  const marker = `<!-- antibug:fix-attempt:${input.attemptId} -->`;
  const body = input.pullRequest
    ? [marker, `A draft Pull Request with a fix was opened: ${input.pullRequest}`, "Review it before merging."]
    : [marker, "The automatic fix did not produce a Pull Request. A person takes it from here.", codeBlock(input.reason)];
  return { marker, body: scrubSecrets(body.join("\n\n")), labels: [] };
}
