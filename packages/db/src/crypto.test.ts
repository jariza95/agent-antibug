import { describe, expect, it } from "vitest";
import { FieldCipher } from "./crypto";

const cipher = new FieldCipher("ab".repeat(32));

describe("FieldCipher", () => {
  it("round-trips text and never stores it in the clear", () => {
    const stored = cipher.encrypt("Ana no puede pagar ✓", "reports.original_text");
    expect(stored).not.toContain("Ana");
    expect(cipher.decrypt(stored, "reports.original_text")).toBe("Ana no puede pagar ✓");
    expect(cipher.encrypt("x", "c")).not.toBe(cipher.encrypt("x", "c"));
    expect(cipher.decrypt(cipher.encrypt("", "c"), "c")).toBe("");
  });

  it("rejects tampering, another column and another key", () => {
    const stored = cipher.encrypt("secret", "a");
    const parts = stored.split(":");
    parts[3] = Buffer.from("SECRET").toString("base64");
    expect(() => cipher.decrypt(parts.join(":"), "a")).toThrow();
    expect(() => cipher.decrypt(stored, "b")).toThrow();
    expect(() => new FieldCipher("cd".repeat(32)).decrypt(stored, "a")).toThrow();
    expect(() => cipher.decrypt("plain text", "a")).toThrow("unreadable");
  });

  it("needs a 32 byte key", () => {
    expect(() => new FieldCipher("abc")).toThrow("ANTIBUG_DATA_KEY");
  });
});
