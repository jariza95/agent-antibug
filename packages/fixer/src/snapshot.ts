/** The files of a repository, in memory: read from a tarball and packed for the sandbox. */
import { gunzipSync } from "node:zlib";
import { extract, pack } from "tar-stream";

export interface RepoFile {
  data: Buffer;
  mode: number;
  /** For a symbolic link. */
  linkname?: string;
}

export type RepoFiles = Map<string, RepoFile>;

/** Uncompressed. */
const MAX_BYTES = 500 * 1024 * 1024;

/** Reads a gzipped tar whose entries are all under one folder, as GitHub sends them. */
export async function readTarball(gzipped: Buffer): Promise<RepoFiles> {
  const tar = gunzipSync(gzipped, { maxOutputLength: MAX_BYTES });
  const files: RepoFiles = new Map();
  const reader = extract();
  reader.end(tar);
  for await (const entry of reader) {
    const chunks: Buffer[] = [];
    for await (const chunk of entry) chunks.push(chunk as Buffer);
    const { name, type, mode = 0o644, linkname } = entry.header;
    const path = name.slice(name.indexOf("/") + 1);
    if (!path || path.split("/").includes("..")) continue;
    if (type === "file") files.set(path, { data: Buffer.concat(chunks), mode });
    else if (type === "symlink" && linkname) files.set(path, { data: Buffer.alloc(0), mode, linkname });
  }
  return files;
}

/**
 * A tar of the files under `prefix`, owned by the user of the sandbox. Every folder has its own
 * entry: one that tar creates by itself would belong to root.
 */
export async function packFiles(files: RepoFiles, prefix: string, uid: number, folders: string[] = []): Promise<Buffer> {
  const writer = pack();
  const owner = { uid, gid: uid, mtime: new Date() };
  const done = new Set<string>();
  type Entry = Parameters<typeof writer.entry>[0];
  const add = (header: Partial<Entry> & { name: string }, data?: Buffer) =>
    new Promise<void>((resolve, reject) => {
      writer.entry({ ...owner, ...header } as Entry, data ?? Buffer.alloc(0), (error) => (error ? reject(error) : resolve()));
    });
  const folder = async (path: string) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const name = `${parts.slice(0, i).join("/")}/`;
      if (done.has(name)) continue;
      done.add(name);
      await add({ name, type: "directory", mode: 0o755 });
    }
  };

  const chunks: Buffer[] = [];
  const read = (async () => {
    for await (const chunk of writer) chunks.push(chunk as Buffer);
  })();
  for (const name of folders) await folder(name);
  for (const [path, file] of files) {
    const name = `${prefix}/${path}`;
    await folder(name.slice(0, name.lastIndexOf("/")));
    if (file.linkname) await add({ name, type: "symlink", linkname: file.linkname });
    else await add({ name, mode: file.mode }, file.data);
  }
  writer.finalize();
  await read;
  return Buffer.concat(chunks);
}
