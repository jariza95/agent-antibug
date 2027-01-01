/** Triage questions built from the system profile (design.md §3.7 and §6.1). */
import type { Layer, SystemProfile } from "@antibug/core";
import type { Question } from "./types";

export const SEVERITY_LEVELS = ["cosmetic", "minor", "major", "critical"];
export const FRUSTRATION_LEVELS = ["calm", "annoyed", "frustrated", "very_angry"];

const LAYER_CRITERIA: Record<Layer, string> = {
  frontend: "UI rendering, client-side logic, browser-specific behaviour",
  backend: "API logic, validation, server-side errors returned by an endpoint",
  database: "Data corruption, slow or failing queries, migrations, missing records",
  architecture: "Design problems spanning several services: race conditions, wrong contracts, missing idempotency",
  infrastructure: "Network, queues, third-party providers, configuration, deployment, certificates",
  server_outage: "The site or its server does not respond: nothing loads or every action fails, connection errors, 502 or 503",
  unknown: "There is not enough information to decide",
};

export interface TriageQuestions extends Record<string, Question> {
  layer: Question;
  service: Question;
  severity: Question;
  frustration: Question;
  complete: Question;
  blocked: Question;
}

/** Asked once per candidate incident (R9.3). */
export const dedupQuestion = (): Question => ({
  type: "noul",
  instructions: "Do new_report and existing_incident report the same problem?",
});

export function triageQuestions(profile: SystemProfile): TriageQuestions {
  const services = Object.fromEntries(profile.services.map((s) => [s.id, `${s.name}. ${s.description}`]));
  return {
    layer: {
      type: "choice",
      instructions: "Which layer of the system most likely causes the problem described in user_report?",
      criteria: { ...LAYER_CRITERIA },
    },
    service: {
      type: "choice",
      instructions: "Which service would a developer have to fix to solve the problem in user_report?",
      criteria: { ...services, unknown: "None of the services above, or not enough information" },
    },
    severity: { type: "score", instructions: "How severe is the impact on the user?", levels: [...SEVERITY_LEVELS] },
    frustration: { type: "score", instructions: "How frustrated is the writer?", levels: [...FRUSTRATION_LEVELS] },
    complete: {
      type: "noul",
      instructions:
        "Does user_report contain enough information (what happened, where, and how to reproduce) for a developer to start investigating?",
    },
    blocked: {
      type: "noul",
      instructions: "Is the user unable to complete their task right now because of this problem?",
    },
  };
}
