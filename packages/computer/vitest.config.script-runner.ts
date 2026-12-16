import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./tests/cloudflare.script-runner.config.ts",
    }),
  ],
  test: {
    globals: true,
    include: ["tests/script-runner.test.ts"],
    testTimeout: 60_000,
  },
});
