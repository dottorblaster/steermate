import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const protocolSource = fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url));
const protocolVersionSource = fileURLToPath(new URL("../protocol/src/version.ts", import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: "@steermate/protocol/version",
        replacement: protocolVersionSource,
      },
      {
        find: "@steermate/protocol",
        replacement: protocolSource,
      },
    ],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
