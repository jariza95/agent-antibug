/** `agent-antibug eval`: measures the pipeline on a labelled dataset (R16). */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { InvalidArgumentError, Option, type Command } from "commander";
import { createDecisionEngine, DEFAULT_MODEL, type DecisionEngine } from "@antibug/decider";
import {
  applyChanges,
  bestInput,
  buildReport,
  DEFAULT_TARGET,
  duplicatesSection,
  evaluateDuplicates,
  profileThresholds,
  runEvaluation,
  runOrder,
  suggest,
  validateDataset,
  type DeciderInput,
  type EvalDeps,
  type ProfileChanges,
} from "@antibug/eval";
import { feedbackRows, readFeedback } from "./feedback";
import { createImageRedactor, createPiiScrubber } from "@antibug/integrations";
import { createChatModel, createEmbedder, createLlm } from "@antibug/pipeline";
import { loadEnvFile } from "./env";
import { resolveFile } from "./files";
import { loadProfile } from "./profile";
import type { CliIo } from "./program";

interface EvalOptions {
  dataset: string;
  profile: string;
  deciderInput: DeciderInput | "both";
  models?: string;
  limit?: number;
  onlyImages?: boolean;
  compareImages?: boolean;
  dedup?: boolean;
  fromFeedback?: boolean;
  targetPrecision?: number;
  write?: boolean;
  concurrency: number;
  llmPerMinute: number;
  out: string;
  cache: string;
}

const positive = (value: string) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new InvalidArgumentError("it must be a positive number");
  return number;
};
const precision = (value: string) => {
  const number = Number(value);
  if (!(number > 0 && number <= 1)) throw new InvalidArgumentError("it must be above 0 and at most 1");
  return number;
};

/** `--models name=url,name=url`: each Decider server holds one model. */
export function decidersFor(models: string | undefined, env: NodeJS.ProcessEnv, warn: (m: string) => void) {
  if (!models) {
    const engine = createDecisionEngine(env, warn);
    return { [engine.model]: engine } as Record<string, DecisionEngine>;
  }
  return Object.fromEntries(
    models.split(",").map((entry) => {
      const [name, url] = entry.split(/=(.*)/s);
      if (!name?.trim() || !url?.trim()) throw new Error("--models takes name=url pairs separated by commas");
      return [name.trim(), createDecisionEngine({ ...env, DECIDER_URL: url.trim(), DECIDER_MODEL: name.trim() }, warn)];
    }),
  );
}

export function addEvalCommand(program: Command, io: CliIo, deps?: EvalDeps): void {
  program
    .command("eval")
    .description("measure accuracy and calibration on a labelled dataset, and suggest thresholds")
    .option("--dataset <file>", "labelled reports, one JSON per line", "eval/dataset.jsonl")
    .option("--profile <file>", "system profile", "system-profile.yaml")
    .addOption(
      new Option("--decider-input <input>", "what the Decider reads")
        .choices(["translated", "original", "both"])
        .default("translated"),
    )
    .option("--models <name=url,...>", "Decider models to compare (default: the one at DECIDER_URL)")
    .option("--limit <n>", "run only the first n reports, a fixed random sample", positive)
    .option("--only-images", "run only the reports with screenshots")
    .option("--compare-images", "also run those without sending the image to the Decider")
    .option("--dedup", "also measure deduplication against the dup_group labels")
    .option("--from-feedback", "add what people corrected in the dashboard (needs DATABASE_URL)")
    .option("--target-precision <p>", `precision the thresholds must reach (default: ${DEFAULT_TARGET})`, precision)
    .option("--write", "write the suggested thresholds in the profile")
    .option("--concurrency <n>", "reports at the same time (a Decider on CPU serves one)", positive, 1)
    .option("--llm-per-minute <n>", "calls to the language model per minute", positive, 12)
    .option("--out <dir>", "where the results go", "eval/results")
    .option("--cache <dir>", "answers already obtained", "eval/cache")
    .action(async (options: EvalOptions, command: Command) => {
      const profile = loadProfile(command, options.profile);
      const datasetUrl = pathToFileURL(resolveFile(options.dataset));
      // Any labelled dataset may be measured, so the minimums of the bundled one do not apply.
      const { rows, errors } = validateDataset(datasetUrl, {
        minRows: 1,
        minGold: 0,
        minWithImages: 0,
        minPii: 0,
        minInjection: 0,
        languages: {},
      });
      if (errors.length > 0) return command.error(`Invalid dataset:\n${errors.slice(0, 20).join("\n")}`);

      if (options.fromFeedback) {
        try {
          if (!deps) loadEnvFile();
          const added = feedbackRows(await readFeedback(process.env));
          io.err(`Added ${added.length} reports from dashboard corrections.\n`);
          rows.push(...added);
        } catch (error) {
          return command.error(`Could not read the corrections: ${(error as Error).message}`);
        }
      }

      let selected = runOrder(rows);
      if (options.onlyImages) selected = selected.filter((r) => r.images.length > 0);
      if (options.limit) selected = selected.slice(0, options.limit);

      let used: EvalDeps;
      try {
        if (!deps) loadEnvFile();
        used = deps ?? {
          llm: createChatModel(),
          ...(profile.images.allowExternalLlm ? { vision: createLlm("antibug-vision") } : {}),
          deciders: decidersFor(options.models, process.env, (message) => io.err(`${message}\n`)),
          pii: createPiiScrubber(),
          redact: createImageRedactor(createPiiScrubber()),
          ...(options.dedup ? { embed: createEmbedder() } : {}),
        };
      } catch (error) {
        return command.error((error as Error).message);
      }

      const started = Date.now();
      const result = await runEvaluation({
        rows: selected,
        datasetDir: datasetUrl,
        profile,
        inputs: options.deciderInput === "both" ? ["translated", "original"] : [options.deciderInput],
        deps: used,
        cacheDir: resolveFile(options.cache),
        concurrency: options.concurrency,
        llmPerMinute: options.llmPerMinute,
        compareImages: options.compareImages ?? false,
        log: (message) => io.err(`${message}\n`),
      });
      if (result.records.length === 0) return command.error("No report could be processed. Are the services running?");

      const date = new Date().toISOString().slice(0, 10);
      const processed = new Set(result.records.map((r) => r.id)).size;
      const notes = [
        `Dataset: \`${options.dataset}\`, ${processed} of its ${rows.length} reports.`,
        `Language model: ${process.env["LLM_CHAT_MODEL"] || "antibug-chat"}. Decider: ${Object.keys(used.deciders).join(", ") || DEFAULT_MODEL}.`,
        ...(rows.every((r) => r.reviewed) ? [] : ["The labels have not all been reviewed by a person."]),
        ...(result.failed > 0 ? [`${result.failed} reports were left out because a service failed.`] : []),
      ];
      const target = options.targetPrecision;
      const report = buildReport(result.records, {
        profile,
        date,
        notes,
        ...(target === undefined ? {} : { targetPrecision: target }),
      });
      const out = resolveFile(options.out);
      mkdirSync(out, { recursive: true });
      let markdown = report.markdown;
      const [model, decider] = Object.entries(used.deciders)[0]!;
      if (options.dedup && used.embed && !result.stopped) {
        const first = result.records.find((r) => r.model === model)!;
        const own = result.records.filter((r) => r.model === model && r.input === first.input && r.sendImages === profile.images.sendToDecider);
        try {
          const duplicates = await evaluateDuplicates(own, {
            profile,
            embed: used.embed,
            decider,
            cacheDir: resolveFile(options.cache),
            log: (message) => io.err(`${message}\n`),
          });
          markdown = `${markdown}\n${duplicatesSection(duplicates)}`;
          report.data["duplicates"] = duplicates;
        } catch (error) {
          io.err(`Deduplication was not measured: ${(error as Error).message}\n`);
        }
      }
      writeFileSync(join(out, `${date}.md`), markdown);
      writeFileSync(join(out, `${date}.json`), `${JSON.stringify(report.data, null, 2)}\n`);
      io.out(`${markdown}\nWritten to ${join(options.out, `${date}.md`)} and .json in ${Math.round((Date.now() - started) / 60_000)} min.\n`);

      if (result.stopped) {
        command.error("Stopped after several failures in a row (quota or a service down?). Run the same command to go on.");
      }
      if (!options.write) return;
      // With several models the thresholds would be a mix: take the first one.
      const own = result.records.filter((r) => r.model === model && r.sendImages === profile.images.sendToDecider);
      const chosen = options.deciderInput === "both" ? bestInput(own) : null;
      const input = chosen ?? (options.deciderInput === "both" ? "translated" : options.deciderInput);
      const changes: ProfileChanges = {
        ...profileThresholds(suggest(own.filter((r) => r.input === input), target ?? DEFAULT_TARGET)),
        ...(chosen ? { deciderInput: chosen } : {}),
      };
      if (Object.keys(changes).length === 0) {
        io.err("No threshold reaches the target precision: the profile was not changed.\n");
        return;
      }
      const path = resolveFile(options.profile);
      writeFileSync(path, applyChanges(readFileSync(path, "utf8"), changes));
      io.err(`Wrote ${JSON.stringify(changes)} to ${options.profile}. Approve it again with "agent-antibug profile approve".\n`);
    });
}
