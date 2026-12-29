/** An open incident that a new report may belong to (R9). */
import type { RoutingDecision } from "../routing";

export interface IncidentCandidate {
  incidentId: string;
  /** Cosine similarity of the embeddings. */
  similarity: number;
  title: string;
  serviceId: string;
  symptom: string;
  errorMessages: string[];
  /** The worst among its reports. */
  severity: { level: number; label: string };
  /** One per report. */
  blocked: number[];
  frustration: number[];
  reportCount: number;
  hasWorkaround: boolean;
  /** Highest error volume seen for the incident. */
  errorRate: number;
  /** Highest confidence with which one of its reports was classified as a server outage. */
  outageConfidence?: number;
  route: RoutingDecision;
}
