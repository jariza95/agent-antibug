import net from "node:net";

/** An external dependency whose status is reported in `/health`. */
export interface HealthChecker {
  /** Stable name of the dependency (key in the response). */
  readonly name: string;
  /** Resolves if the dependency is healthy; otherwise rejects (with a short message and no sensitive data). */
  check(signal: AbortSignal): Promise<void>;
}

export interface DependencyStatus {
  status: "up" | "down";
  latencyMs: number;
  error?: string;
}

export interface HealthReport {
  /** `ok` if all dependencies are up; `down` if any of them failed. */
  status: "ok" | "down";
  dependencies: Record<string, DependencyStatus>;
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

/** Runs all checks in parallel, each with its own timeout. Never rejects. */
export async function runHealthChecks(
  checkers: readonly HealthChecker[],
  timeoutMs: number = DEFAULT_HEALTH_TIMEOUT_MS,
): Promise<HealthReport> {
  const entries = await Promise.all(
    checkers.map(async (checker): Promise<[string, DependencyStatus]> => {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("timeout"));
          }, timeoutMs);
        });
        await Promise.race([checker.check(controller.signal), timeout]);
        return [checker.name, { status: "up", latencyMs: elapsed() }];
      } catch (err) {
        const error = err instanceof Error && err.message ? err.message.slice(0, 200) : "error";
        return [checker.name, { status: "down", latencyMs: elapsed(), error }];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const dependencies = Object.fromEntries(entries);
  const allUp = entries.every(([, s]) => s.status === "up");
  return { status: allUp ? "ok" : "down", dependencies };
}

/** Check via TCP connection (postgres, redis). */
export function tcpChecker(name: string, host: string, port: number): HealthChecker {
  return {
    name,
    check(signal) {
      return new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host, port });
        const done = (err?: Error) => {
          signal.removeEventListener("abort", onAbort);
          socket.destroy();
          if (err) reject(err);
          else resolve();
        };
        const onAbort = () => done(new Error("timeout"));
        signal.addEventListener("abort", onAbort, { once: true });
        socket.once("connect", () => done());
        socket.once("error", () => done(new Error("unreachable")));
      });
    },
  };
}

/** Check via HTTP: any 2xx is healthy. */
export function httpChecker(name: string, url: string): HealthChecker {
  return {
    name,
    async check(signal) {
      let res: Response;
      try {
        res = await fetch(url, { signal });
      } catch {
        throw new Error(signal.aborted ? "timeout" : "unreachable");
      }
      await res.body?.cancel();
      if (!res.ok) throw new Error(`http ${res.status}`);
    },
  };
}
