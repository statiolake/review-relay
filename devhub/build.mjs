// Bundles each part into dist/<role>.js: CommonJS (a part's `main` is
// loaded with `require`), `@devhub/api` and its `std` external (DevHub's
// hosts provide them at run time), Node's modules external.
import { build } from "esbuild";

await build({
  entryPoints: { machine: "src/machine/index.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["@devhub/api", "@devhub/api/*"],
  logLevel: "warning",
});

// The ui part runs in a Worker of DevHub's UI part runner: one bundled file,
// no Node, `@devhub/api` (and the `std` modules it provides) external.
await build({
  entryPoints: { ui: "src/ui/index.ts" },
  outdir: "dist",
  bundle: true,
  platform: "neutral",
  format: "cjs",
  target: "es2022",
  external: ["@devhub/api", "@devhub/api/*"],
  logLevel: "warning",
});

// What the page draws, without any drawing: a plain script beside the page's
// own (`page/app.js`), as the global `ReviewModel`.
await build({
  entryPoints: { model: "src/page/index.ts" },
  outdir: "dist/page",
  bundle: true,
  platform: "browser",
  format: "iife",
  globalName: "ReviewModel",
  target: "es2022",
  logLevel: "warning",
});
