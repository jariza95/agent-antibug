import { defineConfig } from "vitest/config";

// Each app runs `vitest run` from its own folder. This file keeps it from inheriting the
// configuration of the containing repository.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
