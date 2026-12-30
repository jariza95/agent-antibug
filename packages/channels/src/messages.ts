/** What the reporter reads. The summary and the questions are written in English and then translated. */
import type { Classification, Layer, MissingField, SystemProfile, UrgencyResult } from "@antibug/core";

/** Sent at once, before anything is analysed, so it cannot wait for a translation. */
const ACKNOWLEDGEMENTS: Record<string, string> = {
  en: "Got it. I am looking into your report.",
  es: "Recibido. Estoy revisando tu reporte.",
  pt: "Recebido. Estou analisando o seu relato.",
  fr: "Bien reçu. J'analyse votre signalement.",
};

export const acknowledgement = (language: string): string => ACKNOWLEDGEMENTS[language] ?? ACKNOWLEDGEMENTS["en"]!;

const QUESTIONS: Record<MissingField, string> = {
  steps: "the steps that lead to the problem",
  expected: "what you expected to happen",
  environment: "the device, browser or app version you use",
  screenshot: "a screenshot of what you see",
  details: "what you were doing when it happened and what you saw",
};

export const followUpMessage = (missing: readonly MissingField[]): string =>
  ["To look into this we need a bit more information. Could you reply in this thread with:", ...missing.map((m) => `• ${QUESTIONS[m]}`)].join(
    "\n",
  );

const LAYERS: Record<Layer, string> = {
  frontend: "the app you see on screen",
  backend: "the server",
  database: "the database",
  architecture: "the way several services work together",
  infrastructure: "the infrastructure or an external provider",
  server_outage: "the service being down",
  unknown: "not clear yet",
};

export const resolvedMessage = (): string =>
  "The problem you reported has been fixed. Thank you for telling us.\nIf it happens again, send us a new report.";

/** For a report of a problem that had been resolved. The workaround is written by the system, in English. */
export const regressionMessage = (workaround: string | null): string =>
  [
    "Thanks. This problem was reported before and marked as fixed. We have opened it again and raised its priority.",
    ...(workaround ? [`In the meantime: ${workaround}`] : []),
  ].join("\n");

export function summaryMessage(
  classification: Classification | null,
  urgency: UrgencyResult | null,
  profile: SystemProfile,
  alreadyKnown = false,
): string {
  const lines = [
    alreadyKnown
      ? "Thanks. Others have reported this problem already; we have added your report to it."
      : "Thanks, we have recorded your report and a person will review it.",
  ];
  if (urgency && classification && classification.layer.value !== "unknown") {
    const service = profile.services.find((s) => s.id === classification.service.value);
    lines.push(`Priority: ${urgency.priority}.`);
    lines.push(`Likely area: ${LAYERS[classification.layer.value]}${service ? ` (${service.name})` : ""}.`);
  }
  return lines.join("\n");
}
