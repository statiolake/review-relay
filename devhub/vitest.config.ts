import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// `@devhub/api` exports types alone: its `std` is TypeScript source that
// DevHub's hosts bundle and provide at run time. Here it is that source.
const std = fileURLToPath(new URL("node_modules/@devhub/api/std/", import.meta.url));

const highlight = fileURLToPath(new URL("../internal/viewer/assets/highlight/highlight.min.js", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@devhub\/api\/std\/([a-z]+)$/u, replacement: `${std}$1/index.ts` },
      // As the bundle has it (`build.mjs`).
      { find: "highlight.js", replacement: highlight },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
