/** Where the code of a repository runs while it is being fixed (R12.1, R12.2 and R12.8). */
import type { RepoFiles } from "./snapshot";

export interface SandboxSpec {
  /** Image of the service (`services[].aiFix.image`). */
  image: string;
  /** Installs the dependencies. The only step with network access, before any change. */
  setupCommand?: string;
  cpus: number;
  memoryMb: number;
  /** For each command. */
  timeoutSec: number;
}

export interface ExecResult {
  exitCode: number;
  /** Standard output and error together, the end of it if it is long. */
  output: string;
  timedOut: boolean;
}

export interface SandboxHandle {
  /** Runs in the repository, without network. */
  exec(command: string[]): Promise<ExecResult>;
  /** `null` if there is no such file. */
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
  /** Removes the containers and their volume. */
  destroy(): Promise<void>;
}

export interface Sandbox {
  /** A copy of the files with its dependencies installed. */
  create(spec: SandboxSpec, files: RepoFiles): Promise<SandboxHandle>;
}

export class SetupError extends Error {
  constructor(readonly result: ExecResult) {
    super(result.timedOut ? "the setup command ran out of time" : `the setup command failed with code ${result.exitCode}`);
    this.name = "SetupError";
  }
}

/** A path inside the repository: relative, without `..`, and nothing that a shell or tar would read otherwise. */
export function isRepoPath(path: string): boolean {
  if (path === "" || path.length > 300 || path.startsWith("/") || path.startsWith("-") || /[\0\n\r\\]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}
