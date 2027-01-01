/** The sandbox with a real Docker: no network, no credentials, no privileges and nothing left behind. */
import { gzipSync } from "node:zlib";
import Docker from "dockerode";
import { pack } from "tar-stream";
import { describe, expect, it } from "vitest";
import { DockerSandbox } from "./docker";
import { SetupError, type SandboxSpec } from "./sandbox";
import { readTarball, type RepoFiles } from "./snapshot";

const docker = new Docker();
const sandbox = new DockerSandbox(docker);
const spec: SandboxSpec = { image: "node:20-bookworm-slim", cpus: 1, memoryMb: 512, timeoutSec: 60 };
const files: RepoFiles = new Map([
  ["package.json", { data: Buffer.from('{"name":"x"}'), mode: 0o644 }],
  ["src/deep/file.txt", { data: Buffer.from("hello"), mode: 0o644 }],
]);

const leftovers = async () => {
  const containers = await docker.listContainers({ all: true, filters: { label: ["antibug.sandbox"] } });
  const { Volumes } = await docker.listVolumes({ filters: { label: ["antibug.sandbox"] } });
  return containers.length + (Volumes?.length ?? 0);
};

const NETWORK = 'fetch("https://registry.npmjs.org", {signal: AbortSignal.timeout(8000)}).then(() => console.log("ONLINE"), () => console.log("OFFLINE"))';

describe("DockerSandbox", () => {
  it("runs commands on a copy of the files, without network, credentials or privileges", { timeout: 300_000 }, async () => {
    process.env["ANTIBUG_TEST_SECRET"] = "sandbox-must-not-see-this";
    // Setup has network; what it leaves in the repository stays.
    const handle = await sandbox.create({ ...spec, setupCommand: `node -e '${NETWORK}' > setup.txt` }, files);
    try {
      expect((await handle.read("setup.txt"))?.trim()).toBe("ONLINE");
      expect(await handle.read("src/deep/file.txt")).toBe("hello");
      expect((await handle.exec(["node", "-e", NETWORK])).output.trim()).toBe("OFFLINE");
      const env = (await handle.exec(["env"])).output;
      expect(env).not.toContain("sandbox-must-not-see-this");
      expect(env).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD/);
      expect((await handle.exec(["id", "-u"])).output.trim()).toBe("1000");
      expect((await handle.exec(["grep", "CapEff", "/proc/self/status"])).output).toContain("0000000000000000");
      expect((await handle.exec(["sh", "-c", "echo x > /etc/antibug"])).exitCode).not.toBe(0);

      await handle.write("src/new/added.js", "console.log('é')");
      expect((await handle.exec(["node", "src/new/added.js"])).output.trim()).toBe("é");
      // The new folders belong to the sandbox user.
      expect((await handle.exec(["touch", "src/new/other"])).exitCode).toBe(0);
      expect(await handle.read("missing")).toBeNull();
      expect(await handle.read("../home")).toBeNull();
      await expect(handle.write("/etc/passwd", "x")).rejects.toThrow("not a path");
    } finally {
      delete process.env["ANTIBUG_TEST_SECRET"];
      await handle.destroy();
    }
    expect(await leftovers()).toBe(0);
  });

  it("stops a command that runs out of time and cleans up after a failed setup", { timeout: 300_000 }, async () => {
    const handle = await sandbox.create({ ...spec, timeoutSec: 2 }, files);
    try {
      expect(await handle.exec(["sleep", "60"])).toMatchObject({ timedOut: true });
    } finally {
      await handle.destroy();
    }
    const failed = sandbox.create({ ...spec, setupCommand: "echo broken; exit 3" }, files);
    await expect(failed).rejects.toBeInstanceOf(SetupError);
    await failed.catch((error: SetupError) => expect(error.result).toMatchObject({ exitCode: 3, output: "broken\n" }));
    expect(await leftovers()).toBe(0);
  });
});

describe("readTarball", () => {
  it("strips the top folder and ignores paths that leave it", async () => {
    const writer = pack();
    writer.entry({ name: "owner-repo-sha/", type: "directory" });
    writer.entry({ name: "owner-repo-sha/src/a.ts", mode: 0o755 }, "a");
    writer.entry({ name: "owner-repo-sha/../evil" }, "x");
    writer.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of writer) chunks.push(chunk as Buffer);
    const read = await readTarball(gzipSync(Buffer.concat(chunks)));
    expect([...read.keys()]).toEqual(["src/a.ts"]);
    expect(read.get("src/a.ts")).toMatchObject({ mode: 0o755, data: Buffer.from("a") });
  });
});
