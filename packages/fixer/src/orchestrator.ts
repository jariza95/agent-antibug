/**
 * One attempt to fix an incident (R12.5 to R12.8). It runs outside the sandbox and is the only part
 * that writes to GitHub. A Pull Request is opened only if, on a fresh copy of the repository, the
 * new tests fail without the change and all the tests pass with it.
 */
import type { Model } from "@strands-agents/sdk";
import { createTwoFilesPatch } from "diff";
import { buildPullRequest, scrubSecrets, type ServiceProfile, type SystemProfile } from "@antibug/core";
import type { CodeHost } from "@antibug/integrations";
import { inPaths, proposeFix, testResult, type FixProposal } from "./agent";
import { SetupError, type Sandbox, type SandboxHandle, type SandboxSpec } from "./sandbox";
import { readTarball, type RepoFiles } from "./snapshot";

export interface FixRequest {
  incidentId: string;
  title: string;
  /** What the reports say, without personal data. */
  report: string;
  issue: { repo: string; number: number };
  service: ServiceProfile;
  budget: SystemProfile["aiFix"];
}

export type FixStatus = "pr_opened" | "tests_failed" | "budget_exceeded" | "scope_violation" | "error";

export interface FixResult {
  status: FixStatus;
  /** Why there is no Pull Request; empty when there is one. */
  reason: string;
  diff: string;
  filesTouched: string[];
  newTests: string[];
  reasoning: string;
  risks: string[];
  tokensUsed: number;
  durationMs: number;
  prUrl?: string;
  /** What was done, without secrets. */
  log: string;
}

export interface FixDeps {
  sandbox: Sandbox;
  code: CodeHost;
  model: Model;
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|_test\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;
export const isTestFile = (path: string) => TEST_FILE.test(path);

export async function attemptFix(request: FixRequest, deps: FixDeps): Promise<FixResult> {
  const { service, budget } = request;
  const started = Date.now();
  const lines: string[] = [];
  const log = (line: string) => lines.push(scrubSecrets(line));
  const result: FixResult = {
    status: "error",
    reason: "",
    diff: "",
    filesTouched: [],
    newTests: [],
    reasoning: "",
    risks: [],
    tokensUsed: 0,
    durationMs: 0,
    log: "",
  };
  const end = (status: FixStatus, reason: string): FixResult => {
    log(reason ? `${status}: ${reason}` : status);
    return { ...result, status, reason: scrubSecrets(reason), durationMs: Date.now() - started, log: lines.join("\n") };
  };

  const { image, testCommand, setupCommand } = service.aiFix;
  if (!service.aiFix.enabled || !image || !testCommand) return end("error", `service ${service.id} has no image or test command`);
  if (service.repo.paths.length === 0) return end("error", `service ${service.id} has no paths in its repository`);

  const signal = AbortSignal.timeout(budget.maxMinutes * 60_000);
  const spec: SandboxSpec = {
    image,
    cpus: budget.cpus,
    memoryMb: budget.memoryMb,
    timeoutSec: Math.min(budget.maxMinutes * 60, 600),
    ...(setupCommand ? { setupCommand } : {}),
  };
  const test = (sandbox: SandboxHandle) => sandbox.exec(["sh", "-c", testCommand]);
  let handle: SandboxHandle | undefined;
  const fresh = async (files: RepoFiles) => {
    await handle?.destroy();
    handle = undefined;
    handle = await deps.sandbox.create(spec, files);
    return handle;
  };

  try {
    const { repo, defaultBranch } = { repo: service.repo.fullName, defaultBranch: service.repo.defaultBranch };
    const snapshot = await deps.code.snapshot(repo, defaultBranch);
    const files = await readTarball(snapshot.tarball);
    log(`${repo} at ${snapshot.sha}: ${files.size} files`);

    let sandbox = await fresh(files);
    const baseline = await test(sandbox);
    if (baseline.exitCode !== 0) return end("tests_failed", `the tests already fail on ${defaultBranch}:\n${testResult(baseline)}`);

    const proposal: FixProposal = await proposeFix(
      deps.model,
      sandbox,
      { report: request.report, service: `${service.name}. ${service.description}`, paths: service.repo.paths, testCommand, ...budget },
      signal,
      log,
    );
    result.tokensUsed = proposal.tokensUsed;
    result.reasoning = proposal.reasoning;
    result.risks = proposal.risks;

    // Only what really changed, and checked again here: nothing else goes into the Pull Request.
    const edits = [...proposal.edits].filter(([path, content]) => files.get(path)?.data.toString("utf8") !== content);
    result.filesTouched = edits.map(([path]) => path);
    result.newTests = result.filesTouched.filter(isTestFile);
    result.diff = edits
      .map(([path, content]) => createTwoFilesPatch(`a/${path}`, `b/${path}`, files.get(path)?.data.toString("utf8") ?? "", content))
      .join("\n");

    if (proposal.outOfBudget) return end("budget_exceeded", "the agent reached its limit of turns, tokens or time");
    if (result.filesTouched.length > budget.maxFiles || result.filesTouched.some((path) => !inPaths(path, service.repo.paths))) {
      return end("scope_violation", "the change touches too many files or files outside the service");
    }
    if (edits.length === 0) {
      return proposal.refused.length
        ? end("scope_violation", `the agent only tried to change files outside the service: ${proposal.refused.join(", ")}`)
        : end("tests_failed", "the agent changed nothing");
    }
    if (result.newTests.length === 0) return end("tests_failed", "the change has no test that reproduces the bug");
    if (result.newTests.length === result.filesTouched.length) return end("tests_failed", "only tests were changed");

    // The proof, on a copy that the agent has not touched.
    sandbox = await fresh(files);
    for (const [path, content] of edits) if (isTestFile(path)) await sandbox.write(path, content);
    const without = await test(sandbox);
    if (without.exitCode === 0) return end("tests_failed", "the new tests pass without the change, so they do not reproduce the bug");
    if (without.timedOut) return end("tests_failed", "the tests ran out of time");
    for (const [path, content] of edits) if (!isTestFile(path)) await sandbox.write(path, content);
    const withChange = await test(sandbox);
    if (withChange.exitCode !== 0) return end("tests_failed", `the tests fail with the change:\n${testResult(withChange)}`);

    const text = buildPullRequest({
      incidentId: request.incidentId,
      title: request.title,
      issue: request.issue,
      repo,
      reasoning: result.reasoning,
      risks: result.risks,
      files: result.filesTouched,
      newTests: result.newTests,
    });
    const pull = await deps.code.openDraftPullRequest({
      repo,
      baseBranch: defaultBranch,
      baseSha: snapshot.sha,
      branch: `antibug/fix-${request.incidentId}`,
      title: text.title,
      body: text.body,
      files: edits.map(([path, content]) => ({ path, content, executable: ((files.get(path)?.mode ?? 0) & 0o111) !== 0 })),
    });
    result.prUrl = pull.url;
    return end("pr_opened", "");
  } catch (error) {
    if (error instanceof SetupError) return end("error", `${error.message}:\n${testResult(error.result)}`);
    return end(signal.aborted ? "budget_exceeded" : "error", (error as Error).message);
  } finally {
    // R12.8.
    await handle?.destroy();
  }
}
