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
