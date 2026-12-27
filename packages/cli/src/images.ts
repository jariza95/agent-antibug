import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { SystemProfile } from "@antibug/core";
import { sanitizeImages, type SanitizedImages } from "@antibug/integrations";
import { resolveFile } from "./files";

/** Reads the `--image` files and sanitizes them with the limits of the profile. */
export async function loadImages(
  command: Command,
  files: readonly string[],
  profile: SystemProfile,
  reportId: string,
): Promise<SanitizedImages> {
  const inputs = files.map((file) => {
    try {
      return readFileSync(resolveFile(file));
    } catch (error) {
      return command.error(`Could not read ${file}: ${(error as Error).message}`);
    }
  });
  return sanitizeImages(inputs, reportId, profile.images);
}

/** One line per refused image, for the person running the command. */
export function rejections(files: readonly string[], { attachments }: SanitizedImages): string[] {
  return attachments.flatMap((a, i) => (a.status === "accepted" ? [] : [`${files[i]} was rejected: ${a.rejectionReason}`]));
}

export const collect = (file: string, files: string[]): string[] => [...files, file];