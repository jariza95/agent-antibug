import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { describeProfile, parseProfile, type SystemProfile } from "@antibug/core";
import { formatErrors, resolveFile } from "./files";
import { addApproveCommand } from "./onboard";
import type { CliIo } from "./program";

const DEFAULT_FILE = "system-profile.yaml";

/** Reads and validates the profile. If anything fails, ends the command with exit code 1. */
export function loadProfile(command: Command, file: string): SystemProfile {
  let source: string;
  try {
    source = readFileSync(resolveFile(file), "utf8");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "it does not exist" : (error as Error).message;
    return command.error(`Could not read ${file}: ${reason}`);
  }
  const result = parseProfile(source);
  if (result.ok) return result.profile;
  return command.error(formatErrors(file, result.errors));
}

export function addProfileCommands(program: Command, io: CliIo): void {
  const profile = program.command("profile").description("system profile");

  profile
    .command("validate")
    .description("validate the schema, references and dependency graph")
    .argument("[file]", "profile to validate", DEFAULT_FILE)
    .action((file: string, _options: unknown, command: Command) => {
      const loaded = loadProfile(command, file);
      const approval = loaded.approved ? "approved" : "not approved";
      io.out(`${file}: valid (${loaded.services.length} services, ${approval})\n`);
    });

  profile
    .command("show")
    .description("show the services, their criticality and the dependency graph")
    .argument("[file]", "profile to show", DEFAULT_FILE)
    .action((file: string, _options: unknown, command: Command) => {
      io.out(describeProfile(loadProfile(command, file)));
    });

  addApproveCommand(profile, io);
}
