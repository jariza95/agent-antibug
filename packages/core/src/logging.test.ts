import { describe, expect, it, vi } from "vitest";
import { loggerOptions, scrubSecrets } from "./logging";

describe("scrubSecrets", () => {
  it.each([
    ["redis://:hunter2secret@redis:6379", "hunter2secret"],
    ["postgres://antibug:p4ssw0rd@db/antibug", "p4ssw0rd"],
    ["Authorization: Bearer abcdef0123456789", "abcdef0123456789"],
    ["key sk-proj-abcdefghijklmnopqrstuvwxyz", "abcdefghijklmnop"],
    ['{"password":"correct horse"}', "correct"],
    ["GET /x?X-Amz-Signature=deadbeefdeadbeef&a=1", "deadbeefdeadbeef"],
  ])("removes the secret from %s", (text, secret) => {
    expect(scrubSecrets(text)).not.toContain(secret);
  });

  it("leaves ordinary text alone", () => {
    const text = "Checkout returns 500 for report 0190-abc at http://api:8080/health";
    expect(scrubSecrets(text)).toBe(text);
  });

  it("cleans messages and errors before pino writes them", () => {
    const write = vi.fn();
    const error = new Error("cannot connect to redis://:topsecretvalue@redis:6379");
    loggerOptions().hooks.logMethod.call(null, [{ err: error }, "password=topsecretvalue"], write);
    const [first, message] = write.mock.calls[0]!;
    expect(`${first.err.message} ${first.err.stack} ${message}`).not.toContain("topsecretvalue");
  });
});
