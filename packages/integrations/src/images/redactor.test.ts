import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { PiiEntity, PiiScrubber } from "../presidio/scrubber";
import { createImageRedactor, readWithTesseract, type OcrReader } from "./redactor";

const white = (width = 300, height = 100) =>
  sharp({ create: { width, height, channels: 3, background: "white" } })
    .png()
    .toBuffer();

/** Finds the given words as Presidio would: by position in code points. */
const finds = (...secrets: string[]): PiiScrubber => ({
  anonymize: async (text) => {
    const entities: PiiEntity[] = secrets.flatMap((secret) => {
      const at = text.indexOf(secret);
      if (at < 0) return [];
      const start = [...text.slice(0, at)].length;
      return [{ type: "PERSON", start, end: start + [...secret].length }];
    });
    return { text, entities };
  },
});

const pixel = async (image: Buffer, x: number, y: number) => {
  const data = await sharp(image).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer();
  return data[0];
};

/** Two lines of two words, at the positions OCR would report on the enlarged picture. */
const reader: OcrReader = async (png) => {
  const scale = (await sharp(png).metadata()).width / 300;
  const word = (text: string, x: number, y: number) => ({
    text,
    box: { x0: x * scale, y0: y * scale, x1: (x + 60) * scale, y1: (y + 20) * scale },
  });
  return [
    [word("👤", 20, 10), word("Hello", 150, 10)],
    [word("Ana", 20, 60), word("Gómez", 150, 60)],
  ];
};

describe("image redactor", () => {
  it("covers every word of the personal data, and only those", async () => {
    const out = await createImageRedactor(finds("Ana Gómez"), reader)(await white());
    expect(await pixel(out, 50, 70)).toBe(0);
    expect(await pixel(out, 180, 70)).toBe(0);
    // The line above stays, even with a character outside the basic plane before it.
    expect(await pixel(out, 50, 20)).toBe(255);
    expect(await pixel(out, 180, 20)).toBe(255);
    expect(await sharp(out).metadata()).toMatchObject({ format: "png", width: 300, height: 100 });
  });

  it("returns the picture as it was when there is nothing to cover", async () => {
    const image = await white();
    expect(await createImageRedactor(finds(), reader)(image)).toEqual(image);
  });

  it("fails instead of returning a picture it could not check", async () => {
    const image = await white();
    const broken: OcrReader = async () => Promise.reject(new Error("OCR failed"));
    await expect(createImageRedactor(finds(), broken)(image)).rejects.toThrow("OCR failed");
    const down: PiiScrubber = { anonymize: async () => Promise.reject(new Error("Presidio is down")) };
    await expect(createImageRedactor(down, reader)(image)).rejects.toThrow("Presidio is down");
  });

  // The real OCR, offline: the language data comes with the packages.
  it("leaves personal data it covers unreadable to OCR", { timeout: 60_000 }, async () => {
    const image = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="120">` +
          `<rect width="100%" height="100%" fill="white"/>` +
          `<text x="20" y="40" font-size="24" font-family="Arial, sans-serif">Receipt email</text>` +
          `<text x="20" y="90" font-size="24" font-family="Arial, sans-serif">maria.gomez@example.com</text>` +
          `</svg>`,
      ),
    )
      .png()
      .toBuffer();
    const read = async (png: Buffer) => (await readWithTesseract(png)).flatMap((line) => line.map((w) => w.text)).join(" ");
    expect(await read(image)).toContain("maria.gomez@example.com");

    const emails: PiiScrubber = {
      anonymize: async (text) => ({
        text,
        entities: [...text.matchAll(/\S+@\S+/g)].map((m) => ({
          type: "EMAIL_ADDRESS",
          start: [...text.slice(0, m.index)].length,
          end: [...text.slice(0, m.index + m[0].length)].length,
        })),
      }),
    };
    const after = await read(await createImageRedactor(emails)(image));
    expect(after).toContain("Receipt email");
    expect(after).not.toMatch(/maria|gomez|example/);
  });
});
