import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { approveProfile } from "@antibug/core";
import { onboard } from "@antibug/onboarding";
import { formatErrors, resolveFile } from "./files";
import type { CliIo } from "./program";

const DRAFT_FILE = "system-profile.draft.yaml";
const PROFILE_FILE = "system-profile.yaml";

export function addOnboardCommand(program: Command, io: CliIo): void {
  program
    .command("onboard")
    .description("analyze a repository and write a draft system profile")
    .argument("<repo>", "folder to analyze; nothing outside it is read")
    .option("--out <file>", "where to write the draft", DRAFT_FILE)
    .option("--repo <owner/name>", "GitHub repository; detected from the git remote if omitted")
    .option("--force", "overwrite an existing draft")
    .action(async (repo: string, options: { out: string; repo?: string; force?: boolean }, command: Command) => {
      const out = resolveFile(options.out);
      if (existsSync(out) && !options.force) {
        command.error(`${options.out} already exists and may hold your edits. Use --force to overwrite it.`);
      }
      let result: Awaited<ReturnType<typeof onboard>>;
      try {
        result = await onboard(resolveFile(repo), options.repo ? { repoFullName: options.repo } : {});
      } catch (error) {
        return command.error(`Could not analyze ${repo}: ${(error as Error).message}`);
      }
      const { services } = result.discovery;
      if (services.length === 0) command.error(`No services found in ${repo}.`);
      writeFileSync(out, result.draft);
      io.out(
        `Analyzed with: ${result.analyzers.join(", ")}\n` +
          `Found ${services.length} services: ${services.map((s) => s.id.value).join(", ")}\n` +
          `Draft written to ${options.out}. Fill in the empty fields, then run:\n` +
          `  agent-antibug profile approve ${options.out} --by <your-name>\n`,
      );
    });
}

export function addApproveCommand(profile: Command, io: CliIo): void {
  profile
    .command("approve")
    .description("check a draft and write the approved profile")
    .argument("[file]", "draft or profile to approve", DRAFT_FILE)
    .requiredOption("--by <name>", "who approves it")
    .option("--out <file>", `where to write it (default: ${PROFILE_FILE} next to the input)`)
    .option("--force", "replace an existing profile")
    .action((file: string, options: { by: string; out?: string; force?: boolean }, command: Command) => {
      const input = resolveFile(file);
      const out = options.out ? resolveFile(options.out) : join(dirname(input), PROFILE_FILE);
      let source: string;
      try {
        source = readFileSync(input, "utf8");
      } catch (error) {
        return command.error(`Could not read ${file}: ${(error as Error).message}`);
      }
      const result = approveProfile(source, { by: options.by, at: new Date().toISOString() });
      if (!result.ok) return command.error(`${formatErrors(file, result.errors)}\nThe profile was not approved.`);
      // Re-approving a profile in place is expected; replacing a different file is not.
      if (resolve(out) !== resolve(input) && existsSync(out) && !options.force) {
        command.error(`${out} already exists. Use --force to replace it.`);
      }
      writeFileSync(out, result.yaml);
      io.out(`Approved ${result.profile.services.length} services. Written to ${out}\n`);
    });
}
