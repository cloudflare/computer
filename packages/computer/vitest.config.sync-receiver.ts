// Workerd-backed runner for the rpc push receiver in a SQLite-backed
// Durable Object.

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./tests/cloudflare.sync-receiver.config.ts",
    }),
  ],
  test: {
    globals: true,
    include: ["tests/sync-receiver.test.ts"],
  },
});
