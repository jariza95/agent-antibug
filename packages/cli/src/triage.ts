import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import type { BugReport } from "@antibug/core";
import { createDecisionEngine } from "@antibug/decider";
import { createImageRedactor, createObservabilityProvider, createPiiScrubber } from "@antibug/integrations";
import { createChatModel, createLlm, runTriage, type TriageDeps } from "@antibug/pipeline";
import { loadEnvFile } from "./env";
import { collect, loadImages, rejections } from "./images";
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
    .description("remove personal data, translate, read screenshots, extract, classify and prioritize a report")
    .argument("<text>", "report text, in any language")
    .option("--image <file>", "screenshot (repeatable)", collect, [])
    .option("--profile <file>", "system profile", "system-profile.yaml")
    .action(async (text: string, options: { image: string[]; profile: string }, command: Command) => {
      const profile = loadProfile(command, options.profile);
      const draft = cliReport(text);
      const images = await loadImages(command, options.image, profile, draft.id);
      for (const refused of rejections(options.image, images)) io.err(`${refused}\n`);
      let outcome: Awaited<ReturnType<typeof runTriage>>;
      try {
        if (!deps) loadEnvFile();
        const observability = deps ? null : createObservabilityProvider(process.env);
        outcome = await runTriage(
          { ...draft, attachments: images.attachments },
          profile,
          deps ?? {
            model: createChatModel(),
            decider: createDecisionEngine(process.env, (message) => io.err(`${message}\n`)),
            pii: createPiiScrubber(),
            redact: createImageRedactor(createPiiScrubber()),
            vision: (alias) => createLlm(alias),
            ...(observability ? { observability } : {}),
            log: (node, message) => io.err(`${node}: ${message}\n`),
          },
          images.data,
        );
      } catch (error) {
        return command.error(`Triage failed: ${(error as Error).message}`);
      }
      const { report, extraction, classification, urgency, evidence } = outcome;
      const result = {
        reportId: report.id,
        language: report.language ?? null,
        originalText: report.originalText,
        textEn: report.textEn ?? null,
        // Storage keys mean nothing here: the command keeps the images in memory only.
        attachments: report.attachments.map((a) =>
          a.status === "accepted"
            ? { status: a.status, mime: a.mime, width: a.width, height: a.height, vision: a.vision ?? null }
            : { status: a.status, rejectionReason: a.rejectionReason },
        ),
        extraction,
        classification,
        evidence,
        urgency,
        flags: report.flags,
      };
      io.out(`${JSON.stringify(result, null, 2)}\n`);
      if (report.flags.includes("pii_unavailable")) {
        command.error("Presidio is unavailable: nothing was sent to the model or the Decider.");
      }
    });
}
