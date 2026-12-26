/** Removes personal data with Presidio (R17.1, R17.2). */

export interface PiiEntity {
  type: string;
  start: number;
  end: number;
}

export interface Anonymized {
  text: string;
  /** What was replaced, with positions in the original text. Never holds the values. */
  entities: PiiEntity[];
}

export interface PiiScrubber {
  /** Works for any language. */
  anonymize(text: string): Promise<Anonymized>;
}

/** Presidio could not be used. The text must not be sent anywhere (R17.4). */
export class PiiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiiUnavailableError";
  }
}

/** The analyzer is configured with a single, multilingual, pipeline under this code. */
const ANALYZER_LANGUAGE = "en";

const ENTITIES = ["EMAIL_ADDRESS", "PHONE_NUMBER", "CREDIT_CARD", "IP_ADDRESS", "PERSON", "IBAN_CODE", "SECRET"];

interface Pattern {
  entity: string;
  regex: string;
  score: number;
}

/** Sent with every request: secrets and international phone numbers. */
const PATTERNS: readonly Pattern[] = [
  // JSON Web Tokens.
  { entity: "SECRET", regex: "\\beyJ[\\w-]{5,}\\.[\\w-]{5,}\\.[\\w-]{5,}\\b", score: 0.95 },
  // API keys and tokens with a known prefix (OpenAI, Anthropic, Google, GitHub, Slack, AWS, Hugging Face, Stripe).
  {
    entity: "SECRET",
    regex:
      "\\b(sk-[\\w-]{16,}|AIza[\\w-]{30,}|AQ\\.[\\w-]{30,}|gh[pousr]_\\w{30,}|github_pat_\\w{30,}|xox[abprs]-[\\w-]{10,}|AKIA[0-9A-Z]{16}|hf_\\w{30,}|(sk|rk)_(live|test)_\\w{16,})",
    score: 0.95,
  },
  { entity: "SECRET", regex: "(?<=\\bbearer\\s)[\\w.~+/-]{16,}=*", score: 0.9 },
  // The value after "password:", "token=" and the like.
  {
    entity: "SECRET",
    regex:
      "(?<=\\b(password|passwd|pwd|contraseña|clave|senha|mot de passe|token|api[_-]?key|secret)\\s{0,3}[:=]\\s{0,3})[^\\s,;\"']{4,}",
    score: 0.85,
  },
  { entity: "PHONE_NUMBER", regex: "(?<![\\w.])\\+\\d{1,3}(?:[ .()-]{0,2}\\d){7,12}(?!\\d)", score: 0.6 },
];

interface Found {
  entity_type: string;
  start: number;
  end: number;
  score: number;
}

/** Single words that the name model sometimes tags in this kind of report. */
const NOT_NAMES = new Set(["hola", "olá", "bonjour", "regards", "best", "pay", "pagar", "cannot", "redis", "mira", "mañana", "fyi"]);

export interface PresidioOptions {
  analyzerUrl: string;
  anonymizerUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class PresidioScrubber implements PiiScrubber {
  private readonly analyzerUrl: string;
  private readonly anonymizerUrl: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: PresidioOptions) {
    this.analyzerUrl = options.analyzerUrl.replace(/\/+$/, "");
    this.anonymizerUrl = options.anonymizerUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetch = options.fetch ?? fetch;
  }

  async anonymize(text: string): Promise<Anonymized> {
    if (text.trim() === "") return { text, entities: [] };
    // Presidio counts characters (code points), JavaScript counts UTF-16 units.
    const characters = Array.from(text);
    const usable = (await this.analyze(text)).filter((f) => {
      const span = characters.slice(f.start, f.end).join("").trim();
      if (f.entity_type === "PERSON") return !NOT_NAMES.has(span.toLowerCase());
      // `::` alone is a valid IPv6 address and also ordinary punctuation.
      if (f.entity_type === "IP_ADDRESS") return /[0-9a-f]/i.test(span);
      return true;
    });
    if (usable.length === 0) return { text, entities: [] };

    const response = await this.post(`${this.anonymizerUrl}/anonymize`, { text, analyzer_results: usable });
    const anonymized = (response as { text?: unknown }).text;
    if (typeof anonymized !== "string") throw new PiiUnavailableError("unexpected response from the anonymizer");
    const unique = new Map(usable.map((f) => [`${f.entity_type}:${f.start}:${f.end}`, f]));
    return {
      text: anonymized,
      entities: [...unique.values()]
        .map((f) => ({ type: f.entity_type, start: f.start, end: f.end }))
        .sort((a, b) => a.start - b.start),
    };
  }

  private async analyze(text: string): Promise<Found[]> {
    const response = await this.post(`${this.analyzerUrl}/analyze`, {
      text,
      language: ANALYZER_LANGUAGE,
      entities: ENTITIES,
      score_threshold: 0.35,
      ad_hoc_recognizers: PATTERNS.map((pattern, i) => ({
        name: `antibug-${i}`,
        supported_language: ANALYZER_LANGUAGE,
        supported_entity: pattern.entity,
        patterns: [{ name: `antibug-${i}`, regex: pattern.regex, score: pattern.score }],
      })),
    });
    if (!Array.isArray(response)) throw new PiiUnavailableError("unexpected response from the analyzer");
    return response as Found[];
  }

  /** Errors never include the text, which holds personal data. */
  private async post(url: string, body: unknown): Promise<unknown> {
    try {
      const res = await this.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new PiiUnavailableError(`Presidio responded ${res.status}`);
      return (await res.json()) as unknown;
    } catch (error) {
      if (error instanceof PiiUnavailableError) throw error;
      throw new PiiUnavailableError(`cannot reach Presidio at ${new URL(url).origin}`);
    }
  }
}

export function createPiiScrubber(env: NodeJS.ProcessEnv = process.env): PiiScrubber {
  return new PresidioScrubber({
    analyzerUrl: env["PRESIDIO_ANALYZER_URL"] || "http://localhost:5002",
    anonymizerUrl: env["PRESIDIO_ANONYMIZER_URL"] || "http://localhost:5001",
  });
}
