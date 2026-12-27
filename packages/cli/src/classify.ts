import type { Command } from "commander";
import { createDecisionEngine, triageQuestions, type Answer, type DecisionEngine } from "@antibug/decider";
import { loadEnvFile } from "./env";
import { collect, loadImages, rejections } from "./images";
import { loadProfile } from "./profile";
import type { CliIo } from "./program";

const percent = (p: number) => `${(p * 100).toFixed(1).padStart(5)} %`;

function describeAnswer(id: string, answer: Answer): string[] {
  if (answer.type === "noul") return [`${id.padEnd(12)} yes ${percent(answer.noul)}`];
  const ranked = Object.entries(answer.probabilities).sort(([, a], [, b]) => b - a);
  const head =
    answer.type === "choice"
      ? `${id.padEnd(12)} ${answer.choice}`
      : `${id.padEnd(12)} ${ranked[0]?.[0]} (expected level ${answer.score.toFixed(2)})`;
  return [
    `${head}  (confidence ${percent(answer.confidence).trim()})`,
    ...ranked.slice(0, 3).map(([option, p]) => `${" ".repeat(14)}${percent(p)}  ${option}`),
  ];
}

export function addClassifyCommand(program: Command, io: CliIo, engine?: DecisionEngine): void {
  program
    .command("classify")
    .description("classify a report with the Decider, using the questions built from the profile")
    .argument("<text>", "report text")
    .option("--image <file>", "screenshot (repeatable)", collect, [])
    .option("--profile <file>", "system profile", "system-profile.yaml")
    .action(async (text: string, options: { image: string[]; profile: string }, command: Command) => {
      const profile = loadProfile(command, options.profile);
      const sanitized = await loadImages(command, options.image, profile, "classify");
      const refused = rejections(options.image, sanitized);
      if (refused.length) command.error(refused.join("\n"));
      const images = sanitized.attachments.flatMap((a) =>
        a.status === "accepted" ? [{ mime: a.mime, data: sanitized.data.get(a.id)! }] : [],
      );
      try {
        if (!engine) loadEnvFile();
        const decider = engine ?? createDecisionEngine(process.env, (message) => io.err(`${message}\n`));
        const response = await decider.evaluate({
          state: { system: profile.project.description, user_report: { symptom: text } },
          ...(images.length ? { images } : {}),
          questions: triageQuestions(profile),
        });
        const lines = Object.entries(response.answers).flatMap(([id, answer]) => describeAnswer(id, answer));
        io.out(`${lines.join("\n")}\n\nmodel ${response.model}, ${Math.round(response.latencyMs)} ms\n`);
      } catch (error) {
        command.error(`Classification failed: ${(error as Error).message}`);
      }
    });
}
