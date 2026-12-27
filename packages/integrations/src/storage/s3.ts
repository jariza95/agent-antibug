/** Private object storage for sanitized images: MinIO by default, or any S3 compatible service. */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface AttachmentStore {
  put(key: string, data: Uint8Array, mime: string): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  /** A link that works for a few minutes; the bucket itself is private. */
  signedUrl(key: string): Promise<string>;
  delete(key: string): Promise<void>;
}

export const SIGNED_URL_SECONDS = 300;

export class S3Store implements AttachmentStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  /** Creates the bucket if it does not exist. New buckets are private. */
  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw error;
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  /** Rejects if the bucket cannot be reached. */
  async ping(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }

  async put(key: string, data: Uint8Array, mime: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: mime }));
  }

  async get(key: string): Promise<Uint8Array> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!response.Body) throw new Error(`empty object: ${key}`);
    return response.Body.transformToByteArray();
  }

  signedUrl(key: string): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: SIGNED_URL_SECONDS,
    });
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

/**
 * `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and
 * `S3_FORCE_PATH_STYLE` (design.md §2.4.1). The keys default to the bundled MinIO ones.
 */
export function createAttachmentStore(env: NodeJS.ProcessEnv = process.env): S3Store {
  const accessKeyId = env["S3_ACCESS_KEY_ID"] || env["MINIO_ROOT_USER"];
  const secretAccessKey = env["S3_SECRET_ACCESS_KEY"] || env["MINIO_ROOT_PASSWORD"];
  if (!accessKeyId || !secretAccessKey) throw new Error("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not set");
  const client = new S3Client({
    endpoint: env["S3_ENDPOINT"] || "http://localhost:9000",
    region: env["S3_REGION"] || "us-east-1",
    forcePathStyle: env["S3_FORCE_PATH_STYLE"] !== "false",
    credentials: { accessKeyId, secretAccessKey },
    // Several S3 compatible services do not accept the checksums the SDK adds by default.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return new S3Store(client, env["S3_BUCKET"] || "antibug-attachments");
}
