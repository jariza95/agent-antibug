/**
 * A sandbox made of Docker containers (R12.2). Both run as a user without privileges, without
 * capabilities, with a read-only root and limits of CPU, memory and processes, and neither gets
 * any credential. The first one has network access and only runs the setup command on the files as
 * they are in the repository. The second one has none, and everything else runs there. They share
 * one volume, removed at the end.
 */
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import Docker from "dockerode";
import { isRepoPath, SetupError, type ExecResult, type Sandbox, type SandboxHandle, type SandboxSpec } from "./sandbox";
import { packFiles, type RepoFiles } from "./snapshot";

const LABEL = "antibug.sandbox";
const UID = 1000;
const ROOT = "/sandbox";
const REPO = `${ROOT}/repo`;
const HOME = `${ROOT}/home`;
const MAX_OUTPUT = 100_000;
/** Beyond the limit of the command itself, in case the daemon does not answer. */
const GRACE_MS = 30_000;

const ENV = [
  `HOME=${HOME}`,
  `PATH=${HOME}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  `COREPACK_HOME=${HOME}/corepack`,
  "COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
  `npm_config_store_dir=${HOME}/pnpm-store`,
  "CI=1",
];
/** Node images have pnpm and yarn behind corepack, which cannot write its shims in the read-only root. */
const ENABLE_COREPACK = `if command -v corepack >/dev/null; then corepack enable --install-directory ${HOME}/bin; fi`;

export class DockerSandbox implements Sandbox {
  constructor(private readonly docker: Docker = new Docker()) {}

  /** Removes what a previous process left behind. */
  async removeLeftovers(): Promise<void> {
    const containers = await this.docker.listContainers({ all: true, filters: { label: [LABEL] } });
    for (const { Id } of containers) await this.docker.getContainer(Id).remove({ force: true, v: true });
    const { Volumes } = await this.docker.listVolumes({ filters: { label: [LABEL] } });
    for (const { Name } of Volumes ?? []) await this.docker.getVolume(Name).remove({ force: true });
  }

  async create(spec: SandboxSpec, files: RepoFiles): Promise<SandboxHandle> {
    await this.pull(spec.image);
    const volume = `antibug-sandbox-${randomUUID()}`;
    await this.docker.createVolume({ Name: volume, Labels: { [LABEL]: "1" } });
    const containers: Docker.Container[] = [];
    const destroy = async () => {
      for (const container of containers.splice(0)) await container.remove({ force: true, v: true }).catch(ignoreMissing);
      await this.docker.getVolume(volume).remove({ force: true }).catch(ignoreMissing);
    };

    try {
      const setup = await this.start(spec, volume, spec.setupCommand ? "bridge" : "none");
      containers.push(setup);
      await setup.putArchive(await packFiles(files, "repo", UID, ["repo", "home/bin"]), { path: ROOT });
      if (spec.setupCommand) {
        const command = ["sh", "-c", `set -e\n${ENABLE_COREPACK}\n${spec.setupCommand}`];
        const result = await this.run(setup, command, spec.timeoutSec);
        if (result.exitCode !== 0) throw new SetupError(result);
      }
      await setup.remove({ force: true, v: true });
      containers.splice(0);
      // From here on, no network.
      const container = await this.start(spec, volume, "none");
      containers.push(container);

      return {
        exec: (command) => this.run(container, command, spec.timeoutSec),
        read: async (path) => {
          if (!isRepoPath(path)) return null;
          const result = await this.run(container, ["cat", "--", path], 30);
          return result.exitCode === 0 ? result.output : null;
        },
        write: async (path, content) => {
          if (!isRepoPath(path)) throw new Error(`not a path of the repository: ${path}`);
          const file: RepoFiles = new Map([[path, { data: Buffer.from(content, "utf8"), mode: 0o644 }]]);
          await container.putArchive(await packFiles(file, "repo", UID), { path: ROOT });
        },
        destroy,
      };
    } catch (error) {
      await destroy();
      throw error;
    }
  }

  private async pull(image: string): Promise<void> {
    const found = await this.docker
      .getImage(image)
      .inspect()
      .catch((error: unknown) => (ignoreMissing(error), null));
    if (found) return;
    const stream = (await this.docker.pull(image)) as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
    });
  }

  private async start(spec: SandboxSpec, volume: string, network: "bridge" | "none"): Promise<Docker.Container> {
    const memory = spec.memoryMb * 1024 * 1024;
    const container = await this.docker.createContainer({
      Image: spec.image,
      User: `${UID}:${UID}`,
      Env: ENV,
      WorkingDir: ROOT,
      // The commands run with `exec`; this keeps the container up.
      Entrypoint: ["sleep"],
      Cmd: ["infinity"],
      Labels: { [LABEL]: "1" },
      HostConfig: {
        Mounts: [{ Type: "volume", Source: volume, Target: ROOT }],
        NetworkMode: network,
        ReadonlyRootfs: true,
        Tmpfs: { "/tmp": "rw,exec,nosuid,size=1g" },
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        NanoCpus: Math.round(spec.cpus * 1e9),
        Memory: memory,
        MemorySwap: memory,
        PidsLimit: 512,
        Init: true,
      },
    });
    await container.start();
    return container;
  }

  private async run(container: Docker.Container, command: string[], timeoutSec: number): Promise<ExecResult> {
    const seconds = Math.max(1, Math.ceil(timeoutSec));
    const exec = await container.exec({
      Cmd: ["timeout", "-s", "KILL", String(seconds), ...command],
      WorkingDir: REPO,
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const chunks: Buffer[] = [];
    let size = 0;
    const sink = new PassThrough();
    sink.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      while (size > MAX_OUTPUT * 2 && chunks.length > 1) size -= chunks.shift()!.length;
    });
    this.docker.modem.demuxStream(stream, sink, sink);
    const started = Date.now();
    let abandoned = false;
    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(
        () => {
          abandoned = true;
          stream.destroy();
          resolve();
        },
        seconds * 1000 + GRACE_MS,
      );
      const end = (error?: Error) => {
        clearTimeout(guard);
        if (error && !abandoned) reject(error);
        else resolve();
      };
      stream.on("end", () => end());
      stream.on("close", () => end());
      stream.on("error", end);
    });
    const { ExitCode } = await exec.inspect();
    const exitCode = ExitCode ?? -1;
    // `timeout -s KILL` ends with 137, as an out-of-memory kill does: the clock tells them apart.
    const timedOut = abandoned || (exitCode !== 0 && Date.now() - started >= seconds * 1000);
    return { exitCode, output: Buffer.concat(chunks).toString("utf8").slice(-MAX_OUTPUT), timedOut };
  }
}

function ignoreMissing(error: unknown): void {
  if ((error as { statusCode?: number }).statusCode !== 404) throw error;
}
