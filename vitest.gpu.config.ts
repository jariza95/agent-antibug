import { defineConfig } from "vitest/config";

// Only the tests tagged `gpu` (`*.gpu.test.ts`): they require a reachable real Decider
// (DECIDER_URL). They do not run in CI.
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.gpu.test.ts", "scripts/**/*.gpu.test.ts"],
    passWithNoTests: true,
    environment: "node",
    testTimeout: 120_000,
  },
});
