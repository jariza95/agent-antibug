/** What the error tracking of production says about a service (R10, design.md §3.4). */

export interface ErrorIssue {
  id: string;
  title: string;
  errorType: string | null;
  events: number;
  usersAffected: number;
  firstSeen: string;
  lastSeen: string;
  url: string;
}

export interface ObservabilityEvidence {
  provider: string;
  status: "ok" | "unavailable" | "not_configured";
  /** The most frequent first. */
  issues: ErrorIssue[];
  /** Events of all the issues in the window. */
  events: number;
  /** The volume of errors from 0 to 1, for the urgency formula (R10.3). */
  errorRate: number;
  windowMinutes: number;
}

/** 0 with no events, 1 from `cap` events on; each new event weighs less than the one before. */
export const errorRate = (events: number, cap: number): number =>
  events <= 0 ? 0 : Math.min(1, Math.log1p(events) / Math.log1p(cap));
