import { defineConfig } from "vitest/config";

// Only the integration tests (`*.int.test.ts`): they start Postgres, Redis and MinIO with
// testcontainers, so Docker has to be running. Run them with `pnpm test:int`.
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.int.test.ts"],
    passWithNoTests: true,
    environment: "node",
    testTimeout: 60_000,
    // The first run downloads the images.
    hookTimeout: 300_000,
    // One file at a time, to keep few containers running.
    fileParallelism: false,
    // With the default child processes, some runs crashed with ERR_IPC_CHANNEL_CLOSED.
    pool: "threads",
  },
});
