import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@steermate/protocol": fileURLToPath(
        new URL("../../packages/protocol/src/index.ts", import.meta.url),
      ),
      "@steermate/daemon/runtime": fileURLToPath(
        new URL("../../packages/daemon/src/runtime/index.ts", import.meta.url),
      ),
      "@steermate/daemon/browser": fileURLToPath(
        new URL("../../packages/daemon/src/browser/index.ts", import.meta.url),
      ),
      "@steermate/daemon": fileURLToPath(
        new URL("../../packages/daemon/src/index.ts", import.meta.url),
      ),
      "@steermate/extension": fileURLToPath(
        new URL("../../packages/extension/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
