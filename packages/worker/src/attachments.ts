/** Downloads the files of a channel message, makes them safe and stores them (R3). */
import type { ChannelSender } from "@antibug/channels";
import type { SystemProfile } from "@antibug/core";
import type { LoadedReport, Store } from "@antibug/db";
import { sanitizeImages, type AttachmentStore, type TriageJob } from "@antibug/integrations";

export interface SaveFilesDeps {
  store: Pick<Store, "addAttachments">;
  storage: Pick<AttachmentStore, "put">;
}

/**
 * Returns `false` if a file could not be downloaded and `giveUp` is not set, so that the job is
 * tried again. Files already stored are skipped.
 */
export async function saveFiles(
  loaded: LoadedReport,
  files: NonNullable<TriageJob["files"]>,
  fetchAttachment: NonNullable<ChannelSender["fetchAttachment"]>,
  limits: SystemProfile["images"],
  deps: SaveFilesDeps,
  giveUp: boolean,
  log: (message: string) => void,
): Promise<boolean> {
  const ids: string[] = [];
  const inputs: Buffer[] = [];
  for (const file of files) {
    if (loaded.sourceIds.includes(file.id)) continue;
    try {
      inputs.push(await fetchAttachment(file, limits.maxBytes));
      ids.push(file.id);
    } catch (error) {
      if (!giveUp) return false;
      log(`a file was left out: ${(error as Error).message}`);
    }
  }
  if (inputs.length === 0) return true;
  // The limit counts what the report already has.
  const stored = loaded.report.attachments.filter((a) => a.status === "accepted").length;
  const images = await sanitizeImages(inputs, loaded.report.id, { ...limits, maxCount: Math.max(0, limits.maxCount - stored) });
  for (const attachment of images.attachments) {
    if (attachment.status === "accepted") {
      await deps.storage.put(attachment.storageKey, images.data.get(attachment.id)!, attachment.mime);
    }
  }
  await deps.store.addAttachments(
    loaded.report.id,
    images.attachments.map((attachment, i) => ({ sourceId: ids[i]!, attachment })),
  );
  return true;
}
