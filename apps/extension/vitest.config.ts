import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const appRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["background/__tests__/**/*.test.ts", "popup/**/__tests__/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@shared": resolve(appRoot, "..", "..", "packages", "shared", "src", "index.ts"),
    },
  },
});
