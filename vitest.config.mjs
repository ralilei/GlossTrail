import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import hostVerification from "./scripts/verify-ui-artifact.vitest.config.mjs";

export default defineConfig({
  // The default suite also loads the full host fixture and formats its stacks.
  plugins: hostVerification.plugins,
  resolve: {
    alias: {
      obsidian: fileURLToPath(new URL("./tests/helpers/obsidian-vitest-stub.ts", import.meta.url)),
    },
  },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.ts"],
    passWithNoTests: false,
  },
});
