import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { describeProfile, parseProfile, type SystemProfile } from "@antibug/core";
import type { CliIo } from "./program";

const DEFAULT_FILE = "system-profile.yaml";

/** Reads and validates the profile. If anything fails, ends the command with exit code 1. */
function load(command: Command, file: string): SystemProfile {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "it does not exist" : (error as Error).message;
    return command.error(`Could not read ${file}: ${reason}`);
  }
  const result = parseProfile(source);
  if (result.ok) return result.profile;
  const lines = result.errors.map((e) => `${file}:${e.line}:${e.column}  ${e.path ? `${e.path}: ` : ""}${e.message}`);
  const count = result.errors.length === 1 ? "1 error" : `${result.errors.length} errors`;
  return command.error(`${lines.join("\n")}\n${count} in the profile`);
}

export function addProfileCommands(program: Command, io: CliIo): void {
  const profile = program.command("profile").description("system profile");

  profile
    .command("validate")
    .description("validate the schema, references and dependency graph")
    .argument("[file]", "profile to validate", DEFAULT_FILE)
    .action((file: string, _options: unknown, command: Command) => {
      const loaded = load(command, file);
      const approval = loaded.approved ? "approved" : "not approved";
      io.out(`${file}: valid (${loaded.services.length} services, ${approval})\n`);
    });

  profile
    .command("show")
    .description("show the services, their criticality and the dependency graph")
    .argument("[file]", "profile to show", DEFAULT_FILE)
    .action((file: string, _options: unknown, command: Command) => {
      io.out(describeProfile(load(command, file)));
    });
}
