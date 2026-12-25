import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { composeAnalyzer, kubernetesAnalyzer } from "./analyzers/containers";
import { codeownersAnalyzer, migrationsAnalyzer, openApiAnalyzer } from "./analyzers/contracts";
import { goAnalyzer, mavenAnalyzer, packageJsonAnalyzer, pythonAnalyzer } from "./analyzers/manifests";
import { renderDraft, type DraftOptions } from "./draft";
import { kebab, readText } from "./files";
import { mergeFragments, type Discovery } from "./merge";
import type { ProfileAnalyzer } from "./types";

export { renderDraft, type DraftOptions } from "./draft";
export { mergeFragments, type DiscoveredService, type Discovery } from "./merge";
export type * from "./types";

/** Built-in analyzers. New ones are added to this list or passed to `onboard` (R13.7). */
export const DEFAULT_ANALYZERS: readonly ProfileAnalyzer[] = [
  composeAnalyzer,
  kubernetesAnalyzer,
  packageJsonAnalyzer,
  pythonAnalyzer,
  goAnalyzer,
  mavenAnalyzer,
  openApiAnalyzer,
  migrationsAnalyzer,
  codeownersAnalyzer,
];

export interface OnboardResult {
  draft: string;
  discovery: Discovery;
  /** Ids of the analyzers that found something to read. */
  analyzers: string[];
}

/** `owner/name` of the `origin` remote, if the folder is a git clone. Credentials in the URL are discarded. */
async function originRepo(root: string): Promise<string | undefined> {
  const config = await readText(root, ".git/config").catch(() => null);
  const url = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config ?? "")?.[1];
  return /[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url ?? "")?.[1];
}

/** Analyzes only `repoRoot` (R13.8) and returns the draft profile. Writes nothing. */
export async function onboard(
  repoRoot: string,
  options: Partial<DraftOptions> & { analyzers?: readonly ProfileAnalyzer[] } = {},
): Promise<OnboardResult> {
  const root = resolve(repoRoot);
  if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`${repoRoot} is not a folder`);

  const used: ProfileAnalyzer[] = [];
  for (const analyzer of options.analyzers ?? DEFAULT_ANALYZERS) {
    if (await analyzer.detect(root)) used.push(analyzer);
  }
  const discovery = mergeFragments(await Promise.all(used.map((analyzer) => analyzer.analyze(root))));
  const repoFullName = options.repoFullName ?? (await originRepo(root));
  const draft = renderDraft(discovery, {
    ...options,
    ...(repoFullName ? { repoFullName } : {}),
    fallbackName: options.fallbackName ?? (kebab(basename(root)) || "project"),
  });
  return { draft, discovery, analyzers: used.map((a) => a.id) };
}
