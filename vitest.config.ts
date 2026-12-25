import { configDefaults, defineConfig } from "vitest/config";

// Tests tagged `gpu` (`*.gpu.test.ts` files) need a real Decider, on CPU or GPU.
// They are left out of `pnpm test` and CI. Run them with `pnpm test:gpu` (vitest.gpu.config.ts).
export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "scripts/**/*.test.ts", "eval/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "**/*.gpu.test.ts"],
    passWithNoTests: true,
    environment: "node",
  },
});
