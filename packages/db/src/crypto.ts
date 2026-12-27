/** Application-level encryption of personal data at rest (R17.3). */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";

export class FieldCipher {
  private readonly key: Buffer;

  /** `ANTIBUG_DATA_KEY`: 32 bytes as 64 hexadecimal characters. */
  constructor(hexKey: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) throw new Error("ANTIBUG_DATA_KEY must be 64 hexadecimal characters");
    this.key = Buffer.from(hexKey, "hex");
  }

  /** `column` binds the value to where it is stored, so that it cannot be moved to another column. */
  encrypt(plain: string, column: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv).setAAD(Buffer.from(column));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [VERSION, iv, cipher.getAuthTag(), data].map((part) => (typeof part === "string" ? part : part.toString("base64"))).join(":");
  }

  decrypt(stored: string, column: string): string {
    const [version, iv, tag, data] = stored.split(":");
    if (version !== VERSION || !iv || !tag || data === undefined) throw new Error(`unreadable value in ${column}`);
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"), { authTagLength: 16 })
      .setAAD(Buffer.from(column))
      .setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  }
}
