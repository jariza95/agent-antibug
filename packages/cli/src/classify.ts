import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { createDecisionEngine, triageQuestions, type Answer, type DecisionEngine, type DecisionImage } from "@antibug/decider";
import { loadEnvFile } from "./env";
import { resolveFile } from "./files";
import { loadProfile } from "./profile";
import type { CliIo } from "./program";

const MAGIC: [mime: string, test: (b: Buffer) => boolean][] = [
  ["image/png", (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))],
  ["image/jpeg", (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))],
  ["image/webp", (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
];

function readImage(command: Command, file: string): DecisionImage {
  let data: Buffer;
  try {
    data = readFileSync(resolveFile(file));
  } catch (error) {
    return command.error(`Could not read ${file}: ${(error as Error).message}`);
  }
  // The type comes from the content, never from the extension (R3.1).
  const mime = MAGIC.find(([, test]) => test(data))?.[0];
  if (!mime) return command.error(`${file} is not a PNG, JPEG or WebP image`);
  return { mime, data };
}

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
    .option("--image <file>", "screenshot (repeatable)", (file: string, files: string[]) => [...files, file], [])
    .option("--profile <file>", "system profile", "system-profile.yaml")
    .action(async (text: string, options: { image: string[]; profile: string }, command: Command) => {
      const profile = loadProfile(command, options.profile);
      const images = options.image.map((file) => readImage(command, file));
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
