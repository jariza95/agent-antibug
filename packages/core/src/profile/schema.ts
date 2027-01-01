/** System profile (design.md §3.6 and §5). */
import { z } from "zod";
import { ChannelKindSchema } from "../models/report";
import { findCycle } from "./cycles";

export const LayerSchema = z.enum([
  "frontend",
  "backend",
  "database",
  "architecture",
  "infrastructure",
  "server_outage",
  "unknown",
]);
export type Layer = z.infer<typeof LayerSchema>;

/** A service cannot be `unknown` or `server_outage`: those are classification results. */
export const ServiceLayerSchema = LayerSchema.exclude(["unknown", "server_outage"]);

export const PrioritySchema = z.enum(["P0", "P1", "P2", "P3", "P4"]);
export type Priority = z.infer<typeof PrioritySchema>;

const nonEmpty = z.string().trim().min(1);
const kebabId = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be kebab-case (lowercase letters, numbers and hyphens)");
const criticality = z.int().min(1).max(5);
/** Thresholds and similarities. */
const ratio = z.number().min(0).max(1);
const weight = z.number().min(0);
const positiveInt = z.int().positive();

export const ServiceProfileSchema = z.strictObject({
  id: kebabId.refine((id) => id !== "unknown", "`unknown` is reserved"),
  name: nonEmpty,
  /** Criterion for the service question sent to the Decider. */
  description: nonEmpty,
  layer: ServiceLayerSchema,
  /** Always set by the team (R13.3). */
  criticality,
  dependsOn: z.array(nonEmpty).default([]),
  /** GitHub users or teams. */
  owners: z.array(z.string().regex(/^@[\w.-]+(\/[\w.-]+)?$/, "must be @user or @org/team")).min(1),
  repo: z.strictObject({
    fullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "must be owner/repo"),
    paths: z.array(nonEmpty),
    defaultBranch: nonEmpty,
  }),
  sentry: z.strictObject({ project: nonEmpty, tags: z.record(z.string(), z.string()).optional() }).optional(),
  aiFix: z.strictObject({
    enabled: z.boolean(),
    image: nonEmpty.optional(),
    setupCommand: nonEmpty.optional(),
    testCommand: nonEmpty.optional(),
  }),
});
export type ServiceProfile = z.infer<typeof ServiceProfileSchema>;

export const CriticalFlowSchema = z.strictObject({
  id: kebabId,
  name: nonEmpty,
  criticality,
  services: z.array(nonEmpty).min(1),
});
export type CriticalFlow = z.infer<typeof CriticalFlowSchema>;

const ThresholdsSchema = z.strictObject({
  /** A report is incomplete below this. Measured in docs/spike-results.md. */
  complete: ratio.default(0.2),
  aiFixConfidence: ratio.default(0.85),
  /** Probability of "same bug" needed to join an incident. Measured in docs/spike-results.md. */
  dedup: ratio.default(0.5),
  /** The same question, asked about a resolved incident. */
  knownIssue: ratio.default(0.5),
  /** Below this confidence the incident goes to the review queue. */
  reviewQueue: ratio.default(0.7),
});

const WeightsSchema = z.strictObject({
  severity: weight.default(25),
  criticality: weight.default(25),
  propagation: weight.default(20),
  reports: weight.default(10),
  blocked: weight.default(10),
  errorRate: weight.default(10),
  frustration: weight.default(5),
  /** Subtracts, does not add. */
  workaround: weight.default(10),
});

const score = z.number().min(0).max(100);
const UrgencyConfigSchema = z.strictObject({
  weights: WeightsSchema.prefault({}),
  caps: z
    .strictObject({ propagation: z.number().positive().default(20), reports: z.number().positive().default(50) })
    .prefault({}),
  /** Minimum score for each priority; below P3 is P4. */
  cutoffs: z
    .strictObject({ P0: score.default(75), P1: score.default(55), P2: score.default(35), P3: score.default(20) })
    .prefault({}),
  unknownServiceCriticality: criticality.default(3),
  /** From this confidence, a `server_outage` counts the highest criticality and propagation. */
  serverOutageConfidence: ratio.default(0.4),
});
export type UrgencyConfig = z.infer<typeof UrgencyConfigSchema>;

/**
 * Custom profile rule. It can only send to `human` or `page`, so it never makes routing
 * more permissive (design.md §8). It applies when all conditions match.
 */
export const RoutingRuleConfigSchema = z.strictObject({
  id: kebabId,
  when: z
    .strictObject({
      layers: z.array(LayerSchema).min(1).optional(),
      services: z.array(nonEmpty).min(1).optional(),
      priorities: z.array(PrioritySchema).min(1).optional(),
    })
    .refine((when) => Object.keys(when).length > 0, "needs at least one condition"),
  route: z.enum(["human", "page"]),
});
export type RoutingRuleConfig = z.infer<typeof RoutingRuleConfigSchema>;

/** Destination of `page` alerts. It is a channel with no source thread or message. */
const PageChannelSchema = z.strictObject({
  kind: ChannelKindSchema,
  workspaceId: nonEmpty,
  channelId: nonEmpty,
  threadId: z.string().default(""),
  messageId: z.string().default(""),
});

const ImagesSchema = z.strictObject({
  maxBytes: positiveInt.default(10_485_760),
  maxCount: positiveInt.default(5),
  maxDimension: positiveInt.default(2048),
  /** Off by default: personal data is covered first, but the OCR can miss text and faces stay. */
  allowExternalLlm: z.boolean().default(false),
  localVisionModel: nonEmpty.optional(),
  sendToDecider: z.boolean().default(true),
});

export const SystemProfileSchema = z
  .strictObject({
    version: z.literal(1),
    project: z.strictObject({ name: nonEmpty, description: nonEmpty, dashboardUrl: z.url() }),
    /** `null` while it is a draft (R13.6). */
    approved: z.strictObject({ by: nonEmpty, at: z.iso.datetime(), hash: nonEmpty }).nullable(),
    services: z.array(ServiceProfileSchema).min(1),
    criticalFlows: z.array(CriticalFlowSchema).default([]),
    thresholds: ThresholdsSchema.prefault({}),
    urgency: UrgencyConfigSchema.prefault({}),
    routing: z
      .strictObject({ extraRules: z.array(RoutingRuleConfigSchema).default([]), pageChannel: PageChannelSchema.optional() })
      .prefault({}),
    images: ImagesSchema.prefault({}),
    followUp: z
      .strictObject({ maxRounds: z.int().min(0).default(2), timeoutHours: z.number().positive().default(24) })
      .prefault({}),
    dedup: z
      .strictObject({
        windowHours: z.number().positive().default(72),
        minSimilarity: ratio.default(0.75),
        maxCandidates: positiveInt.default(5),
      })
      .prefault({}),
    kb: z.strictObject({ minSimilarity: ratio.default(0.82) }).prefault({}),
    observability: z
      .strictObject({
        windowMinutes: positiveInt.default(60),
        /** Events in the window from which the error volume counts as the highest. */
        errorEventsCap: positiveInt.default(100),
      })
      .prefault({}),
    aiFix: z
      .strictObject({
        maxFiles: positiveInt.default(5),
        maxTokens: positiveInt.default(200_000),
        maxMinutes: z.number().positive().default(15),
        cpus: z.number().positive().default(2),
        memoryMb: positiveInt.default(4096),
      })
      .prefault({}),
    privacy: z.strictObject({ translateAfterPii: z.boolean().default(true) }).prefault({}),
    /** Language in which the report is sent to the Decider (design.md §6.3). */
    decider: z.strictObject({ input: z.enum(["translated", "original"]).default("translated") }).prefault({}),
    retention: z.strictObject({ days: positiveInt.nullable().default(180) }).prefault({}),
  })
  .superRefine((profile, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });

    const serviceIds = new Set<string>();
    profile.services.forEach((service, i) => {
      if (serviceIds.has(service.id)) issue(["services", i, "id"], `duplicate service: ${service.id}`);
      serviceIds.add(service.id);
    });

    const checkRefs = (ids: string[], path: (string | number)[]) =>
      ids.forEach((id, i) => {
        if (!serviceIds.has(id)) issue([...path, i], `service ${id} does not exist`);
      });

    profile.services.forEach((service, i) => checkRefs(service.dependsOn, ["services", i, "dependsOn"]));

    const flowIds = new Set<string>();
    profile.criticalFlows.forEach((flow, i) => {
      if (flowIds.has(flow.id)) issue(["criticalFlows", i, "id"], `duplicate flow: ${flow.id}`);
      flowIds.add(flow.id);
      checkRefs(flow.services, ["criticalFlows", i, "services"]);
    });

    profile.routing.extraRules.forEach((rule, i) =>
      checkRefs(
        rule.when.services?.filter((id) => id !== "unknown") ?? [],
        ["routing", "extraRules", i, "when", "services"],
      ),
    );

    const cycle = findCycle(profile.services);
    if (cycle) {
      const at = profile.services.findIndex((s) => s.id === cycle[0]);
      issue(["services", at, "dependsOn"], `dependency cycle: ${cycle.join(" → ")}`);
    }

    const { cutoffs, weights } = profile.urgency;
    const levels = ["P0", "P1", "P2", "P3"] as const;
    for (let i = 1; i < levels.length; i++) {
      const level = levels[i]!;
      if (cutoffs[level] >= cutoffs[levels[i - 1]!]) {
        issue(["urgency", "cutoffs", level], `cutoffs must be decreasing: ${level} must be lower than ${levels[i - 1]}`);
      }
    }

    const { workaround: _subtracts, ...positive } = weights;
    const total = Object.values(positive).reduce((sum, w) => sum + w, 0);
    if (total <= 0) issue(["urgency", "weights"], "at least one positive weight must be greater than 0");
    else if (weights.frustration > total * 0.05 + 1e-9) {
      const share = ((weights.frustration / total) * 100).toFixed(1);
      issue(["urgency", "weights", "frustration"], `frustration cannot exceed 5% of the weights (it is ${share}%)`);
    }
  });

export type SystemProfile = z.infer<typeof SystemProfileSchema>;
