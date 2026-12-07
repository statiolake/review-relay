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
- **A narrow page** (below 900px of the page's own width, a container
  query in `page/style.css`; DevHub's side page): the review's column with
  its 保留中 / 送信済み / すべて filters is not drawn. レビューを送信 and a
  comments button are in the file header; the button opens the comments as
  a popover pointing up at it, every comment listed: a click goes to it, ↩
  replies (a new comment on the same lines, also offered on a comment in the
  code), and the overall comment, how comments are sent and the Agent move
  into it. `C` opens it (on a wide page, `C` shows or hides the column).
- **The Agent** the review goes to (送り先) is a link chip, as DevHub draws
  a place (its `devhub:` link chip): a click, Enter or Space has DevHub
  follow the Agent's `devhub:agent/<id>` link (`links.open`, the
  `openAgent` request), as a chip in DevHub is followed — the Agent shown,
  a closed one reopened, and a link that leads nowhere said by DevHub's own
  notice. On a DevHub without `links.open` (found by the call's presence,
  not a version) it is the same pill, not a link.
- **Failures**: the page never catches; its global `error` and
  `unhandledrejection` listeners show each failure in its banner and handle
  it (`preventDefault`), so DevHub, which says over a frame what the frame
  leaves unhandled, does not say it again. A refusal of the part (the
  `error` of a `response`) is its sentence; anything else is a bug of the
  page, shown with its stack. Its scripts must be of the frame's own origin
  for that: on a DevHub whose frames are opaque-origin (before DevHub
  `ede3c9b4`) Chromium hides what they throw ("Script error.") and drops
  their rejections.
- **Tests**: `test/page.test.ts` draws `page/` in Google Chrome (Playwright's
  `chrome` channel, or the browser `CHROME` names) with a fake part.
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
  `command.task` and `pages.show`; this release needs a DevHub that has them,
  and that knows the `links.open` capability the `ui` part declares
  (DevHub `131de203`): an older one refuses the manifest at install.
