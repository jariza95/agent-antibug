import { createHash } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { AttachmentSchema } from "@antibug/core";
import { sanitizeImages } from "./sanitizer";

const limits = { maxBytes: 1_000_000, maxCount: 2, maxDimension: 100 };

const solid = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#336699" } });
const png = (width = 20, height = 10) => solid(width, height).png().toBuffer();

async function one(input: Uint8Array, overrides: object = {}) {
  const result = await sanitizeImages([input], "r1", { ...limits, ...overrides });
  const attachment = result.attachments[0]!;
  return { attachment, data: result.data.get(attachment.id) };
}

describe("sanitizeImages", () => {
  it("accepts a real image and describes the sanitized file", async () => {
    const { attachment, data } = await one(await png());
    expect(AttachmentSchema.safeParse(attachment).success).toBe(true);
    expect(attachment).toMatchObject({ status: "accepted", mime: "image/png", width: 20, height: 10, bytes: data!.length });
    if (attachment.status !== "accepted") return;
    expect(attachment.sha256).toBe(createHash("sha256").update(data!).digest("hex"));
    expect(attachment.storageKey).toBe(`reports/r1/${attachment.id}.png`);
  });

  it("goes by the content, not the name: other types are rejected and nothing is kept", async () => {
    for (const input of [Buffer.from("%PDF-1.7 pretending to be a .png"), await solid(5, 5).gif().toBuffer()]) {
      const { attachment, data } = await one(input);
      expect(attachment).toMatchObject({ status: "rejected_type" });
      expect(data).toBeUndefined();
    }
    // A PNG header followed by garbage.
    const broken = (await png()).subarray(0, 30);
    expect((await one(broken)).attachment).toMatchObject({ status: "rejected_type" });
  });

  it("limits size and count, keeping the rest", async () => {
    const image = await png();
    const big = Buffer.concat([image, Buffer.alloc(2_000)]);
    expect((await one(big, { maxBytes: 1_000 })).attachment).toMatchObject({ status: "rejected_size" });

    const result = await sanitizeImages([image, Buffer.from("junk"), image, image], "r1", limits);
    expect(result.attachments.map((a) => a.status)).toEqual(["accepted", "rejected_type", "accepted", "rejected_count"]);
    expect(result.data.size).toBe(2);
  });

  it("removes EXIF, GPS included, and applies the orientation first", async () => {
    const tagged = await solid(40, 20)
      .jpeg()
      .withExif({ IFD0: { Copyright: "Jane Doe" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "4/1 36/1 0/1" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(tagged).metadata()).exif).toBeDefined();

    const { attachment, data } = await one(tagged);
    const metadata = await sharp(data!).metadata();
    expect(metadata.exif).toBeUndefined();
    expect(metadata.orientation).toBeUndefined();
    expect(data!.includes("Jane Doe")).toBe(false);
    // Orientation 6 is a quarter turn.
    expect(attachment).toMatchObject({ mime: "image/jpeg", width: 20, height: 40 });
  });

  it("resizes to the maximum side without enlarging", async () => {
    expect((await one(await png(400, 200))).attachment).toMatchObject({ width: 100, height: 50 });
    expect((await one(await png(30, 20))).attachment).toMatchObject({ width: 30, height: 20 });
  });

  it("refuses a pixel bomb without decoding it", async () => {
    // 49 megapixels that compress to a few kilobytes.
    const bomb = await png(7000, 7000);
    expect(bomb.length).toBeLessThan(limits.maxBytes);
    expect((await one(bomb)).attachment).toMatchObject({ status: "rejected_size", rejectionReason: "too many pixels" });
  });
});
