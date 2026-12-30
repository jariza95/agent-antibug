/** Paints over the personal data in a screenshot before any model sees it (R3.6, R17.1). */
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { createWorker, OEM } from "tesseract.js";
import type { PiiScrubber } from "../presidio/scrubber";

/**
 * The same picture with black boxes over the personal data found in its text. It fails rather than
 * return a picture it could not check. Faces, photos and text the OCR misses stay as they are.
 */
export type ImageRedactor = (data: Uint8Array) => Promise<Buffer>;

export interface OcrWord {
  text: string;
  box: { x0: number; y0: number; x1: number; y1: number };
}

/** The words of each line of text in the picture. */
export type OcrReader = (png: Buffer) => Promise<OcrWord[][]>;

/** The languages of the product: es, en, pt and fr. */
const LANGUAGES = ["eng", "spa", "por", "fra"];

/** Text in screenshots is small: OCR reads it better enlarged. */
const OCR_SIDE = 3000;
const MAX_SCALE = 3;

/** Pixels added around a word, so that no edge of a letter is left visible. */
const PADDING = 3;

const require = createRequire(import.meta.url);

/**
 * The language data comes from npm packages, so nothing is downloaded at run time. Tesseract
 * wants every file in one folder.
 */
async function collectTrainedData(folder: string): Promise<void> {
  for (const code of LANGUAGES) {
    const root = dirname(require.resolve(`@tesseract.js-data/${code}/package.json`));
    const file = `${code}.traineddata.gz`;
    await copyFile(join(root, "4.0.0_best_int", file), join(folder, file));
  }
}

export const readWithTesseract: OcrReader = async (png) => {
  const folder = await mkdtemp(join(tmpdir(), "antibug-ocr-"));
  try {
    await collectTrainedData(folder);
    // One worker per picture: there is nothing to close when the process ends.
    const worker = await createWorker(LANGUAGES, OEM.LSTM_ONLY, {
      langPath: folder,
      cacheMethod: "none",
      // Without a handler, an error inside the worker thread takes the process down.
      errorHandler: () => {},
    });
    try {
      const { data } = await worker.recognize(png, {}, { blocks: true });
      return (data.blocks ?? []).flatMap((block) =>
        block.paragraphs.flatMap((paragraph) =>
          paragraph.lines.map((line) => line.words.map((word) => ({ text: word.text, box: word.bbox }))),
        ),
      );
    } finally {
      await worker.terminate();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};
export function createImageRedactor(pii: PiiScrubber, read: OcrReader = readWithTesseract): ImageRedactor {
  return async (input) => {
    const { width, height } = await sharp(input).metadata();
    const scale = Math.min(MAX_SCALE, Math.max(1, OCR_SIDE / Math.max(width, height)));
    const enlarged = await sharp(input)
      .flatten({ background: "white" })
      .greyscale()
      .resize({ width: Math.round(width * scale) })
      .png()
      .toBuffer();
    const lines = await read(enlarged);

    // The words as one text, remembering where each one is. Presidio counts code points.
    let text = "";
    let length = 0;
    const words: (OcrWord & { start: number; end: number })[] = [];
    const append = (part: string) => {
      text += part;
      length += [...part].length;
    };
    for (const line of lines) {
      if (text) append("\n");
      line.forEach((word, i) => {
        if (i > 0) append(" ");
        const start = length;
        append(word.text);
        words.push({ ...word, start, end: length });
      });
    }

    const { entities } = await pii.anonymize(text);
    const boxes = words
      .filter((word) => entities.some((e) => e.start < word.end && e.end > word.start))
      .map(({ box }) => {
        const left = Math.max(0, Math.floor(box.x0 / scale) - PADDING);
        const top = Math.max(0, Math.floor(box.y0 / scale) - PADDING);
        const right = Math.min(width, Math.ceil(box.x1 / scale) + PADDING);
        const bottom = Math.min(height, Math.ceil(box.y1 / scale) + PADDING);
        return { left, top, width: right - left, height: bottom - top };
      })
      .filter((box) => box.width > 0 && box.height > 0);

    if (boxes.length === 0) return Buffer.from(input);
    return sharp(input)
      .composite(
        boxes.map(({ left, top, width, height }) => ({
          input: { create: { width, height, channels: 3 as const, background: "black" } },
          left,
          top,
        })),
      )
      .toBuffer();
  };
}
