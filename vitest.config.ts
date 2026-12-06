import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["packages/protocol", "packages/web", "tests/integration/vitest.config.ts"],
  },
});
