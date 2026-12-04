# Review Relay for DevHub

The extension's parts: `src/machine` runs the core; `src/ui` serves the
review page, `page/` (the standalone viewer's UI in a DevHub frame,
speaking `src/ui/frame.ts`'s messages).

- **Bundle** (CI and the release): `scripts/devhub-bundle.sh` builds `dist/`
  with esbuild alone; `@devhub/api` stays external, so no token and no
  private dependency is fetched.
- **Local development**: `pnpm install` fetches `@devhub/api` (a git
  dependency on `statiolake/devhub`, private), then `pnpm run check` (tsc),
  `pnpm test` and `pnpm run build`. `tsc` and the tests need the real
  `@devhub/api` and are not run in CI.
- **Commands**: the palette's "Review: Open Current File" (`command.palette`
  in `manifest.json`), run with the Editor's current file and cursor
  (`ui.active`).
