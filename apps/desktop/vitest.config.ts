import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const appRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    pool: "threads",
    threads: {
      singleThread: true,
    },
  },
  resolve: {
    alias: {
      "@extension-ipc": resolve(appRoot, "..", "extension", "popup", "lib", "ipc.ts"),
      "@shared": resolve(appRoot, "..", "..", "packages", "shared", "src", "index.ts"),
    },
  },
});
