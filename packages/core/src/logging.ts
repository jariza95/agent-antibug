/** Keeps secrets out of logs (R18.2). */

const SECRETS: readonly [RegExp, string][] = [
  // Credentials inside a URL: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"']*:[^\s/@"']+@/gi, "$1[REDACTED]@"],
  [/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}\b/g, "[REDACTED]"],
  [
    /\b(sk-[\w-]{16,}|AIza[\w-]{30,}|AQ\.[\w-]{30,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|hf_\w{30,}|(sk|rk)_(live|test)_\w{16,})/g,
    "[REDACTED]",
  ],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\b((password|passwd|secret|token|api[_-]?key|x-amz-signature|x-amz-credential)["']?\s*[:=]\s*["']?)[^\s"',&}]{4,}/gi, "$1[REDACTED]"],
];

export function scrubSecrets(text: string): string {
  return SECRETS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
}

function scrub(value: unknown): unknown {
  if (typeof value === "string") return scrubSecrets(value);
  if (value instanceof Error) {
    const clean = new Error(scrubSecrets(value.message));
    clean.name = value.name;
    if (value.stack) clean.stack = scrubSecrets(value.stack);
    return clean;
  }
  return value;
}

/** Options for pino (and therefore for Fastify's logger). */
export function loggerOptions() {
  return {
    redact: {
      paths: ["req.headers.authorization", 'req.headers["x-slack-signature"]', 'req.headers["x-api-key"]', "req.headers.cookie", '*.headers["x-slack-signature"]'],
      censor: "[REDACTED]",
    },
    hooks: {
      logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void) {
        const cleaned = args.map((arg) =>
          arg && typeof arg === "object" && !(arg instanceof Error) && "err" in arg
            ? { ...arg, err: scrub((arg as { err: unknown }).err) }
            : scrub(arg),
        );
        method.apply(this, cleaned);
      },
    },
  };
}
