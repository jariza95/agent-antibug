import { Command } from "commander";
import { APP_NAME, VERSION } from "@antibug/core";
import { addClassifyCommand } from "./classify";
import { addEvalCommand } from "./eval";
import { addOnboardCommand } from "./onboard";
import { addProfileCommands } from "./profile";
import { addTriageCommand } from "./triage";
import { addUserCommand } from "./user";

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

export function buildProgram(io: CliIo = defaultIo): Command {
  const program = new Command();
  program
    .name(APP_NAME)
    .description("Bug triage agent")
    .version(VERSION, "-v, --version", "show the version")
    .configureOutput({
      writeOut: io.out,
      writeErr: io.err,
    })
    .exitOverride();

  program
    .command("version")
    .description("show the version")
    .action(() => {
      io.out(`${APP_NAME} ${VERSION}\n`);
    });

  addProfileCommands(program, io);
  addOnboardCommand(program, io);
  addClassifyCommand(program, io);
  addTriageCommand(program, io);
  addEvalCommand(program, io);
  addUserCommand(program, io);

  return program;
}
