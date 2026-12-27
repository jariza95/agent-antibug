import type { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { createAttachmentStore, S3Store } from "./s3";

/** Records the commands; `fail` decides which ones throw, with that HTTP status. */
function client(fail: Record<string, number> = {}) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    sent.push({ name, input: command.input });
    if (fail[name]) throw Object.assign(new Error(name), { $metadata: { httpStatusCode: fail[name] } });
    return {};
  });
  return { sent, s3: { send } as unknown as S3Client };
}

describe("S3Store", () => {
  it("creates the bucket only when it is missing", async () => {
    const missing = client({ HeadBucketCommand: 404 });
    await new S3Store(missing.s3, "b").ensureBucket();
    expect(missing.sent.map((c) => c.name)).toEqual(["HeadBucketCommand", "CreateBucketCommand"]);
    // Never with a public ACL.
    expect(missing.sent[1]!.input).toEqual({ Bucket: "b" });

    const existing = client();
    await new S3Store(existing.s3, "b").ensureBucket();
    expect(existing.sent).toHaveLength(1);
    await expect(new S3Store(client({ HeadBucketCommand: 403 }).s3, "b").ensureBucket()).rejects.toThrow();
  });

  it("stores objects with their type", async () => {
    const { sent, s3 } = client();
    const store = new S3Store(s3, "b");
    await store.put("reports/r1/a.png", new Uint8Array([1]), "image/png");
    await store.delete("reports/r1/a.png");
    expect(sent[0]!.input).toMatchObject({ Bucket: "b", Key: "reports/r1/a.png", ContentType: "image/png" });
    expect(sent[1]!.name).toBe("DeleteObjectCommand");
  });

  it("signs links that expire in five minutes", async () => {
    const store = createAttachmentStore({ S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" });
    const url = new URL(await store.signedUrl("reports/r1/a.png"));
    expect(url.origin + url.pathname).toBe("http://localhost:9000/antibug-attachments/reports/r1/a.png");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.toString()).not.toContain("=s&");
  });

  it("needs credentials", () => {
    expect(() => createAttachmentStore({})).toThrow("S3_ACCESS_KEY_ID");
    expect(createAttachmentStore({ MINIO_ROOT_USER: "u", MINIO_ROOT_PASSWORD: "p" })).toBeInstanceOf(S3Store);
  });
});
