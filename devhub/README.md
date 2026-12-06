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
- **Task entry**: 差分を開く (`d`), `command.task` in `manifest.json`, on
  DevHub's task popover and palette for a task with an open Workspace: the
  `open` subcommand shows that Workspace with this page (`pages.show`).
- **From DevHub's built-in tab**: DevHub converts its `review.json` into
  this extension's Workspace storage once (DevHub's `docs/review.md`, "From
  the Review tab"): the state under `review`, and the viewed marks under
  `devhub-import`, which the machine part gives to the core's import when it
  starts (`src/machine/devhubImport.ts`) and then empties, keeping only a
  diff to try again (the core not answering); a diff the core refuses and a
  path whose blob git no longer has are dropped and logged. DevHub then
  deletes `refs/devhub-review/<id>` and the key.
- **API**: `@devhub/api` is pinned to a DevHub commit (`package.json`) with
  `command.task` and `pages.show`; this release needs a DevHub that has them.
