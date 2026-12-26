import { describe, expect, it, vi } from "vitest";
import { createPiiScrubber, PiiUnavailableError, PresidioScrubber } from "./scrubber";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake Presidio: the analyzer returns `found`, the anonymizer marks that it was called. */
function presidio(found: () => object[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    return String(url).endsWith("/analyze") ? json(found()) : json({ text: "scrubbed" });
  });
  const scrubber = new PresidioScrubber({ analyzerUrl: "http://a:3000", anonymizerUrl: "http://b:3000/", fetch });
  const bodies = () => fetch.mock.calls.map((call) => JSON.parse(call[1]!.body as string));
  return { scrubber, fetch, bodies };
}

const person = (start: number, end: number) => ({ entity_type: "PERSON", start, end, score: 0.85 });

describe("PresidioScrubber", () => {
  it("asks for the R17.2 entities and secrets, and replaces what is found", async () => {
    const { scrubber, bodies } = presidio(() => [person(0, 3)]);
    const result = await scrubber.anonymize("Ana no puede pagar");
    expect(result).toEqual({ text: "scrubbed", entities: [{ type: "PERSON", start: 0, end: 3 }] });
    const [analyze] = bodies();
    expect(analyze).toMatchObject({ language: "en" });
    expect(analyze.entities).toEqual(
      expect.arrayContaining(["EMAIL_ADDRESS", "PHONE_NUMBER", "CREDIT_CARD", "IP_ADDRESS", "PERSON", "IBAN_CODE", "SECRET"]),
    );
    expect(analyze.ad_hoc_recognizers.map((r: { supported_entity: string }) => r.supported_entity)).toContain("SECRET");
  });

  it("ignores words that the model mistakes for names", async () => {
    const { scrubber } = presidio(() => [person(0, 4)]);
    expect((await scrubber.anonymize("Hola, no puedo pagar")).entities).toEqual([]);
    expect((await scrubber.anonymize("Juan no puede pagar")).entities).toHaveLength(1);
  });

  it("does not take bare punctuation for an IP address", async () => {
    const { scrubber } = presidio(() => [{ entity_type: "IP_ADDRESS", start: 0, end: 2, score: 0.6 }]);
    expect((await scrubber.anonymize(":: nada")).entities).toEqual([]);
  });

  it("does not call the anonymizer when there is nothing to replace", async () => {
    const { scrubber, fetch } = presidio(() => []);
    expect(await scrubber.anonymize("no funciona")).toEqual({ text: "no funciona", entities: [] });
    expect(await scrubber.anonymize("   ")).toMatchObject({ entities: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("fails as unavailable, without the text in the error", async () => {
    const down = new PresidioScrubber({
      analyzerUrl: "http://a:3000",
      anonymizerUrl: "http://b:3000",
      fetch: vi.fn<typeof globalThis.fetch>(async () => {
        throw new TypeError("secret text");
      }),
    });
    await expect(down.anonymize("secret text")).rejects.toThrow(PiiUnavailableError);
    await expect(down.anonymize("secret text")).rejects.not.toThrow("secret text");
    const broken = presidio(() => []).scrubber;
    expect(broken).toBeDefined();
    const error500 = new PresidioScrubber({
      analyzerUrl: "http://a:3000",
      anonymizerUrl: "http://b:3000",
      fetch: vi.fn<typeof globalThis.fetch>(async () => json({}, 500)),
    });
    await expect(error500.anonymize("x y")).rejects.toThrow("Presidio responded 500");
    expect(createPiiScrubber({})).toBeInstanceOf(PresidioScrubber);
  });
});
