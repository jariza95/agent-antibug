/**
 * Reading a repository and opening draft Pull Requests (R12.1, R12.5 and R12.7). The app needs
 * `contents: write` and `pull_requests: write`. It only ever writes to `antibug/` branches: never
 * to the default one, and it neither merges nor marks anything as ready for review.
 */
import type { App } from "@octokit/app";
import { githubApp, installationClient, rateLimit, type GitHubOptions } from "./tracker";

export interface RepoSnapshot {
  /** Commit of the branch. */
  sha: string;
  /** Gzipped tar, with every file under one folder. */
  tarball: Buffer;
}

export interface DraftPullRequest {
  repo: string;
  baseBranch: string;
  /** The commit the files were changed from. */
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  files: { path: string; content: string; executable?: boolean }[];
}

export interface CodeHost {
  snapshot(repo: string, branch: string): Promise<RepoSnapshot>;
  /** Returns the Pull Request already opened from that branch, if there is one. */
  openDraftPullRequest(input: DraftPullRequest): Promise<{ number: number; url: string }>;
}

const BRANCH_PREFIX = "antibug/";

export class GitHubCodeHost implements CodeHost {
  private readonly app: App;

  constructor(options: GitHubOptions) {
    this.app = githubApp(options);
  }

  async snapshot(repo: string, branch: string): Promise<RepoSnapshot> {
    const [owner, name] = repo.split("/") as [string, string];
    try {
      const github = await installationClient(this.app, owner, name);
      const { data: ref } = await github.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
        owner,
        repo: name,
        ref: `heads/${branch}`,
      });
      const sha = ref.object.sha;
      const { data } = await github.request("GET /repos/{owner}/{repo}/tarball/{ref}", { owner, repo: name, ref: sha });
      return { sha, tarball: Buffer.from(data as ArrayBuffer) };
    } catch (error) {
      throw rateLimit(error) ?? error;
    }
  }

  async openDraftPullRequest(input: DraftPullRequest): Promise<{ number: number; url: string }> {
    if (!input.branch.startsWith(BRANCH_PREFIX) || input.branch === input.baseBranch) {
      throw new Error(`refusing to write to the branch ${input.branch}`);
    }
    const [owner, repo] = input.repo.split("/") as [string, string];
    const at = { owner, repo };
    try {
      const github = await installationClient(this.app, owner, repo);
      const { data: open } = await github.request("GET /repos/{owner}/{repo}/pulls", {
        ...at,
        head: `${owner}:${input.branch}`,
        state: "all",
      });
      if (open[0]) return { number: open[0].number, url: open[0].html_url };

      const { data: base } = await github.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
        ...at,
        commit_sha: input.baseSha,
      });
      const { data: tree } = await github.request("POST /repos/{owner}/{repo}/git/trees", {
        ...at,
        base_tree: base.tree.sha,
        tree: input.files.map((file) => ({
          path: file.path,
          mode: file.executable ? ("100755" as const) : ("100644" as const),
          type: "blob" as const,
          content: file.content,
        })),
      });
      const { data: commit } = await github.request("POST /repos/{owner}/{repo}/git/commits", {
        ...at,
        message: input.title,
        tree: tree.sha,
        parents: [input.baseSha],
      });
      try {
        await github.request("POST /repos/{owner}/{repo}/git/refs", { ...at, ref: `refs/heads/${input.branch}`, sha: commit.sha });
      } catch (error) {
        // Left by an attempt that stopped before opening its Pull Request.
        if ((error as { status?: number }).status !== 422) throw error;
        await github.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
          ...at,
          ref: `heads/${input.branch}`,
          sha: commit.sha,
          force: true,
        });
      }
      const { data } = await github.request("POST /repos/{owner}/{repo}/pulls", {
        ...at,
        title: input.title,
        body: input.body,
        head: input.branch,
        base: input.baseBranch,
        draft: true,
      });
      return { number: data.number, url: data.html_url };
    } catch (error) {
      throw rateLimit(error) ?? error;
    }
  }
}
