/**
 * Issues through a GitHub App (R11). It needs `issues: write` and `metadata: read` on the
 * repositories it is installed in.
 */
import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import type { CommentContent, IssueContent, PullRequestRef } from "@antibug/core";

export interface IssueRef {
  repo: string;
  number: number;
  url: string;
}

export interface IssueTracker {
  /** Opens the issue, or returns the one already opened for the same marker. */
  upsertIssue(issue: IssueContent): Promise<IssueRef>;
  /** Comments once per marker and replaces the labels of the same prefix, keeping the others. */
  updateIssue(issue: { repo: string; number: number }, comment: CommentContent): Promise<void>;
  /** What people wrote about the fix: its Pull Requests and the comments of the issue. */
  readResolution(issue: { repo: string; number: number }, pullRequests: readonly PullRequestRef[]): Promise<ResolutionNotes>;
}

export interface ResolutionNotes {
  pullRequests: { title: string; body: string }[];
  comments: string[];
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
const PAGE = 100;
const MAX_PAGES = 20;
/** The last ones usually explain the fix. */
const MAX_NOTES = 20;
const MAX_PULL_REQUESTS = 5;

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
export function rateLimit(error: unknown): RateLimitedError | null {
  const { status, response } = error as RequestFailure;
  if (status !== 403 && status !== 429) return null;
  const headers = response?.headers ?? {};
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) return new RateLimitedError(retryAfter * 1000);
  if (headers["x-ratelimit-remaining"] !== "0") return status === 429 ? new RateLimitedError(DEFAULT_WAIT_MS) : null;
  const reset = Number(headers["x-ratelimit-reset"]) * 1000 - Date.now();
  return new RateLimitedError(reset > 0 ? reset : DEFAULT_WAIT_MS);
}

/** The GitHub App, with the time limit and base address of the options. */
export function githubApp(options: GitHubOptions): App {
  const doFetch = options.fetch ?? fetch;
  const Client = Octokit.defaults({
    userAgent: "agent-antibug",
    ...(options.baseUrl ? { baseUrl: options.baseUrl.replace(/\/+$/, "") } : {}),
    request: {
      fetch: (url: string | URL, init?: RequestInit) => doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
    },
  });
  return new App({ appId: options.appId, privateKey: options.privateKey, Octokit: Client });
}

/** A client with the permissions of the installation in that repository. */
export async function installationClient(app: App, owner: string, repo: string) {
  const { data } = await app.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo });
  return app.getInstallationOctokit(data.id);
}

export class GitHubIssueTracker implements IssueTracker {
  private readonly app: App;
  private readonly labels = new Set<string>();

  constructor(options: GitHubOptions) {
    this.app = githubApp(options);
  }

  private clientFor(owner: string, repo: string) {
    return installationClient(this.app, owner, repo);
  }

  private async ensureLabel(github: Awaited<ReturnType<GitHubIssueTracker["clientFor"]>>, fullName: string, name: string) {
    if (this.labels.has(`${fullName} ${name}`)) return;
    const [owner, repo] = fullName.split("/") as [string, string];
    try {
      await github.request("POST /repos/{owner}/{repo}/labels", { owner, repo, name, color: LABEL_COLOR });
    } catch (error) {
      // 422: it already exists.
      if ((error as RequestFailure).status !== 422) throw error;
    }
    this.labels.add(`${fullName} ${name}`);
  }

  async updateIssue(issue: { repo: string; number: number }, comment: CommentContent): Promise<void> {
    const [owner, repo] = issue.repo.split("/") as [string, string];
    const at = { owner, repo, issue_number: issue.number };
    try {
      const github = await this.clientFor(owner, repo);
      let commented = false;
      for (let page = 1; !commented && page <= MAX_PAGES; page++) {
        const { data } = await github.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, per_page: PAGE, page });
        commented = data.some((c) => c.body?.includes(comment.marker));
        if (data.length < PAGE) break;
      }
      if (!commented) await github.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, body: comment.body });

      if (comment.reopen) await github.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { ...at, state: "open" });

      const { data: current } = await github.request("GET /repos/{owner}/{repo}/issues/{issue_number}/labels", at);
      const names = current.map((label) => label.name);
      if (comment.labels.every((label) => names.includes(label))) return;
      for (const label of comment.labels) await this.ensureLabel(github, issue.repo, label);
      const prefixes = comment.labels.map((label) => label.slice(0, label.indexOf(":") + 1));
      await github.request("PUT /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...at,
        labels: [...names.filter((name) => !prefixes.some((prefix) => name.startsWith(prefix))), ...comment.labels],
      });
    } catch (error) {
      throw rateLimit(error) ?? error;
    }
  }

  async readResolution(issue: { repo: string; number: number }, pullRequests: readonly PullRequestRef[]): Promise<ResolutionNotes> {
    const [owner, repo] = issue.repo.split("/") as [string, string];
    const at = { owner, repo, issue_number: issue.number };
    try {
      const github = await this.clientFor(owner, repo);
      let comments: string[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { data } = await github.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, per_page: PAGE, page });
        // Not those of bots, Antibug's own among them.
        const written = data.flatMap((c) => (c.body && c.user?.type !== "Bot" ? [c.body] : []));
        comments = [...comments, ...written].slice(-MAX_NOTES);
        if (data.length < PAGE) break;
      }
      const pulls: ResolutionNotes["pullRequests"] = [];
      for (const pr of pullRequests.slice(-MAX_PULL_REQUESTS)) {
        const [prOwner, prRepo] = pr.repo.split("/") as [string, string];
        try {
          const client = await this.clientFor(prOwner, prRepo);
          const { data } = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
            owner: prOwner,
            repo: prRepo,
            pull_number: pr.number,
          });
          pulls.push({ title: data.title, body: data.body ?? "" });
        } catch (error) {
          // Without permission to read Pull Requests, what the issue says is enough.
          const { status } = error as RequestFailure;
          if (rateLimit(error) || (status !== 403 && status !== 404)) throw error;
        }
      }
      return { pullRequests: pulls, comments };
    } catch (error) {
      throw rateLimit(error) ?? error;
    }
  }

  async upsertIssue(issue: IssueContent): Promise<IssueRef> {
    const [owner, repo] = issue.repo.split("/") as [string, string];
    try {
      const github = await this.clientFor(owner, repo);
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

      for (const name of issue.labels) await this.ensureLabel(github, issue.repo, name);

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
export function githubOptions(env: NodeJS.ProcessEnv): GitHubOptions | null {
  const appId = env["GITHUB_APP_ID"];
  // In an env file the key fits in one line, with \n for the line breaks.
  const privateKey = env["GITHUB_APP_PRIVATE_KEY"]?.replace(/\\n/g, "\n");
  if (!appId && !privateKey) return null;
  if (!appId || !privateKey) throw new Error("set both GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY, or neither");
  return { appId, privateKey, ...(env["GITHUB_API_URL"] ? { baseUrl: env["GITHUB_API_URL"] } : {}) };
}

export function createIssueTracker(env: NodeJS.ProcessEnv): GitHubIssueTracker | null {
  const options = githubOptions(env);
  return options && new GitHubIssueTracker(options);
}
