import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const protocolSource = fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url));
const protocolVersionSource = fileURLToPath(new URL("../protocol/src/version.ts", import.meta.url));
const devTarget = process.env.STEERMATE_DEV_TARGET ?? "http://127.0.0.1:7420";
const devWsTarget = devTarget.replace(/^http/, "ws");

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
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: devTarget,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (request) => {
            request.setHeader("origin", devTarget);
          });
        },
      },
      "/healthz": {
        target: devTarget,
        changeOrigin: true,
      },
      "/ws": {
        target: devWsTarget,
        ws: true,
        changeOrigin: true,
        headers: { origin: devTarget },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
  },
});
