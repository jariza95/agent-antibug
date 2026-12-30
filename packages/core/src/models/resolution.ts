/** GitHub saying that the bug of an issue is fixed (R14.1). */

export interface PullRequestRef {
  /** `owner/name`, which can differ from the repository of the issue. */
  repo: string;
  number: number;
  url: string;
}

export interface IssueResolved {
  repo: string;
  issue: number;
  /** When the issue was closed or the Pull Request merged. */
  closedAt: string;
  pullRequest?: PullRequestRef;
}
