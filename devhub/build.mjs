// Bundles each part into dist/<role>.js: CommonJS (a part's `main` is
// loaded with `require`), `@devhub/api` and its `std` external (DevHub's
// hosts provide them at run time), Node's modules external.
import { fileURLToPath } from "node:url";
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

// The code of a view is coloured by the viewer's own copy of highlight.js,
// the one in the repository.
const highlight = fileURLToPath(new URL("../internal/viewer/assets/highlight/highlight.min.js", import.meta.url));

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
  alias: { "highlight.js": highlight },
  logLevel: "warning",
});

// The page's script, beside `page/`'s own files: DevHub's parts are served
// to the frame by DevHub, never bundled.
await build({
  entryPoints: { page: "src/view/main.ts" },
  outdir: "dist/page",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2023",
  charset: "utf8",
  external: ["/.devhub/*"],
  logLevel: "warning",
});
