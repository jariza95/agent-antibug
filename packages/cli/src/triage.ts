import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import type { BugReport } from "@antibug/core";
import { createDecisionEngine } from "@antibug/decider";
import { createPiiScrubber } from "@antibug/integrations";
import { createChatModel, runTriage, type TriageDeps } from "@antibug/pipeline";
import { loadEnvFile } from "./env";
import { loadProfile } from "./profile";
import type { CliIo } from "./program";

function cliReport(text: string): BugReport {
  const id = randomUUID();
  return {
    id,
    channel: { kind: "api", workspaceId: "cli", channelId: "cli", threadId: id, messageId: id },
    reporter: { externalId: "cli" },
    receivedAt: new Date().toISOString(),
    originalText: text,
    attachments: [],
    followUps: [],
    flags: [],
  };
}

export function addTriageCommand(program: Command, io: CliIo, deps?: TriageDeps): void {
  program
    .command("triage")
    .description("remove personal data, translate, extract and classify a report")
    .argument("<text>", "report text, in any language")
    .option("--profile <file>", "system profile", "system-profile.yaml")
    .action(async (text: string, options: { profile: string }, command: Command) => {
      const profile = loadProfile(command, options.profile);
      let outcome: Awaited<ReturnType<typeof runTriage>>;
      try {
        if (!deps) loadEnvFile();
        outcome = await runTriage(
          cliReport(text),
          profile,
          deps ?? {
            model: createChatModel(),
            decider: createDecisionEngine(process.env, (message) => io.err(`${message}\n`)),
            pii: createPiiScrubber(),
            log: (node, message) => io.err(`${node}: ${message}\n`),
          },
        );
      } catch (error) {
        return command.error(`Triage failed: ${(error as Error).message}`);
      }
      const { report, extraction, classification } = outcome;
      const result = {
        reportId: report.id,
        language: report.language ?? null,
        originalText: report.originalText,
        textEn: report.textEn ?? null,
        extraction,
        classification,
        flags: report.flags,
      };
      io.out(`${JSON.stringify(result, null, 2)}\n`);
      if (report.flags.includes("pii_unavailable")) {
        command.error("Presidio is unavailable: nothing was sent to the model or the Decider.");
      }
    });
}
