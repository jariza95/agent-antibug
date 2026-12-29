/**
 * Issues through a GitHub App (R11). It needs `issues: write` and `metadata: read` on the
 * repositories it is installed in.
 */
import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import type { IssueContent } from "@antibug/core";

export interface IssueRef {
  repo: string;
  number: number;
  url: string;
}

export interface IssueTracker {
  /** Opens the issue, or returns the one already opened for the same marker. */
  upsertIssue(issue: IssueContent): Promise<IssueRef>;
}

/** GitHub asks to wait; this is not a failed attempt. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`GitHub rate limit: retry in ${Math.ceil(retryAfterMs / 1000)} s`);
    this.name = "RateLimitedError";
  }
}

export interface GitHubOptions {
  appId: string;
  /** PEM. */
  privateKey: string;
  /** For GitHub Enterprise Server. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

const TIMEOUT_MS = 30_000;
const DEFAULT_WAIT_MS = 60_000;
const LABEL_COLOR = "d93f0b";

interface Issue {
  number: number;
  html_url: string;
  body?: string | null;
}

interface RequestFailure {
  status?: number;
  response?: { headers?: Record<string, string | undefined> };
}

/** Turns GitHub's two ways of saying "slow down" into one error. */
function rateLimit(error: unknown): RateLimitedError | null {
  const { status, response } = error as RequestFailure;
  if (status !== 403 && status !== 429) return null;
  const headers = response?.headers ?? {};
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) return new RateLimitedError(retryAfter * 1000);
  if (headers["x-ratelimit-remaining"] !== "0") return status === 429 ? new RateLimitedError(DEFAULT_WAIT_MS) : null;
  const reset = Number(headers["x-ratelimit-reset"]) * 1000 - Date.now();
  return new RateLimitedError(reset > 0 ? reset : DEFAULT_WAIT_MS);
}

export class GitHubIssueTracker implements IssueTracker {
  private readonly app: App;
  private readonly labels = new Set<string>();

  constructor(options: GitHubOptions) {
    const doFetch = options.fetch ?? fetch;
    const Client = Octokit.defaults({
      userAgent: "agent-antibug",
      ...(options.baseUrl ? { baseUrl: options.baseUrl.replace(/\/+$/, "") } : {}),
      request: {
        fetch: (url: string | URL, init?: RequestInit) => doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
      },
    });
    this.app = new App({ appId: options.appId, privateKey: options.privateKey, Octokit: Client });
  }

  async upsertIssue(issue: IssueContent): Promise<IssueRef> {
    const [owner, repo] = issue.repo.split("/") as [string, string];
    try {
      const { data: installation } = await this.app.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo });
      const github = await this.app.getInstallationOctokit(installation.id);
      // The list API, unlike search, shows an issue as soon as it is created.
      const { data: recent } = await github.request("GET /repos/{owner}/{repo}/issues", {
        owner,
        repo,
        labels: "antibug",
        state: "all",
        per_page: 100,
      });
      const existing = (recent as Issue[]).find((i) => i.body?.includes(issue.marker));
      if (existing) return { repo: issue.repo, number: existing.number, url: existing.html_url };

      for (const name of issue.labels) {
        if (this.labels.has(`${issue.repo} ${name}`)) continue;
        try {
          await github.request("POST /repos/{owner}/{repo}/labels", { owner, repo, name, color: LABEL_COLOR });
        } catch (error) {
          // 422: it already exists.
          if ((error as RequestFailure).status !== 422) throw error;
        }
        this.labels.add(`${issue.repo} ${name}`);
      }

      const { data } = await github.request("POST /repos/{owner}/{repo}/issues", {
        owner,
        repo,
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
        assignees: issue.assignees,
      });
      return { repo: issue.repo, number: data.number, url: data.html_url };
    } catch (error) {
      throw rateLimit(error) ?? error;
    }
  }
}

/** `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`; `null` if GitHub is not configured. */
export function createIssueTracker(env: NodeJS.ProcessEnv): GitHubIssueTracker | null {
  const appId = env["GITHUB_APP_ID"];
  // In an env file the key fits in one line, with \n for the line breaks.
  const privateKey = env["GITHUB_APP_PRIVATE_KEY"]?.replace(/\\n/g, "\n");
  if (!appId && !privateKey) return null;
  if (!appId || !privateKey) throw new Error("set both GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY, or neither");
  return new GitHubIssueTracker({ appId, privateKey, ...(env["GITHUB_API_URL"] ? { baseUrl: env["GITHUB_API_URL"] } : {}) });
}
