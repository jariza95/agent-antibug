/** Turns untrusted uploads into safe images (R3.1 to R3.4, design.md §10.2). */
import { createHash, randomUUID } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";
import type { AcceptedAttachment, Attachment } from "@antibug/core";

export interface ImageLimits {
  maxBytes: number;
  maxCount: number;
  /** Longest side of the stored image, in pixels. */
  maxDimension: number;
}

/** Images with more pixels than this are not decoded at all. */
export const MAX_INPUT_PIXELS = 40_000_000;

const FORMATS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
} as const;

export interface SanitizedImages {
  /** One per input, in the same order. */
  attachments: Attachment[];
  /** Sanitized bytes of the accepted attachments, by attachment id. */
  data: Map<string, Buffer>;
}

async function sanitizeOne(
  input: Uint8Array,
  reportId: string,
  maxDimension: number,
): Promise<{ attachment: AcceptedAttachment; data: Buffer } | string> {
  // The type comes from the content, never from a file name or a header.
  const mime = (await fileTypeFromBuffer(input))?.mime;
  if (!mime || !Object.hasOwn(FORMATS, mime)) return "not a PNG, JPEG or WebP image";
  const type = mime as keyof typeof FORMATS;

  // Re-encoding drops EXIF (location included) and anything appended to the file.
  // Orientation is applied first, because it is part of the metadata that goes away.
  const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize({ width: maxDimension, height: maxDimension, fit: "inside", withoutEnlargement: true });
  const encoder = type === "image/png" ? image.png() : type === "image/jpeg" ? image.jpeg({ quality: 90 }) : image.webp({ quality: 90 });
  const { data, info } = await encoder.toBuffer({ resolveWithObject: true });

  const id = randomUUID();
  return {
    data,
    attachment: {
      status: "accepted",
      id,
      mime: type,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      width: info.width,
      height: info.height,
      storageKey: `reports/${reportId}/${id}.${FORMATS[type]}`,
    },
  };
}

export async function sanitizeImages(
  inputs: readonly Uint8Array[],
  reportId: string,
  limits: ImageLimits,
): Promise<SanitizedImages> {
  const result: SanitizedImages = { attachments: [], data: new Map() };
  const reject = (input: Uint8Array, status: "rejected_type" | "rejected_size" | "rejected_count", rejectionReason: string) =>
    result.attachments.push({ status, id: randomUUID(), bytes: input.length, rejectionReason });

  for (const input of inputs) {
    if (result.data.size >= limits.maxCount) {
      reject(input, "rejected_count", `more than ${limits.maxCount} images`);
      continue;
    }
    // Checked before anything is decoded.
    if (input.length > limits.maxBytes) {
      reject(input, "rejected_size", `larger than ${limits.maxBytes} bytes`);
      continue;
    }
    try {
      const sanitized = await sanitizeOne(input, reportId, limits.maxDimension);
      if (typeof sanitized === "string") reject(input, "rejected_type", sanitized);
      else {
        result.attachments.push(sanitized.attachment);
        result.data.set(sanitized.attachment.id, sanitized.data);
      }
    } catch (error) {
      if (/pixel limit/i.test((error as Error).message)) reject(input, "rejected_size", "too many pixels");
      else reject(input, "rejected_type", "the image could not be decoded");
    }
  }
  return result;
}
