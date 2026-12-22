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
- **A press** is drawn at once and answered after: the model
  (`src/page/review.ts`, no DOM) lays what was pressed over the review the
  part told last until the part answers it; refused, it is taken back and
  the sentence shown. Nothing is shown as sent before the Agent has it
  (送っています…). The part tells what a request changed before it answers it.
  Views are kept by their base and content, those beside the one shown read
  ahead. `page/app.js` draws by keys (`draw`): what does not differ keeps its
  node, focus and scroll.
- **Drafts**: words written and not added stay at their place (lines, a
  comment edited, an element) when another line or file is pressed or with
  Esc, listed as 下書き; やめる throws them away. The part keeps a copy for a
  frame drawn anew.
- **The base** (基準): ブランチ is the core's `--branch` — the one chosen for
  the branch, else the base of its open pull request, else the branch it was
  cut from — with the others there are under it, one press each (`chooseBase`),
  the choice kept per branch. Its name, its commit, how it was chosen and
  what git has not finished (a merge, a rebase) are said there, and what may be
  wrong with it when GitHub could not be asked (`gh` must be on the
  machine's PATH and signed in). 指定 takes a name, with Enter: a branch is
  compared from where this one left it, a commit or a tag from itself, and
  `X...` from the merge base with `X`. A name the core does not know is
  refused under the field, and the review stays as it was. 再読込 finds the
  base anew. The field is no `<form>`: DevHub's frame is sandboxed without
  `allow-forms`, so a form's `submit` event never comes in it.
- **The keys**: from DevHub `85c18e03` the page has them as it opens or its
  pane is chosen, and a press in it makes its pane the focused one. On a
  DevHub before it, `<CR>` or a press puts the keys in the page.
- **Choosing the Agent** (送り先): with two or more Agents in the Workspace
  (`agents.list`, DevHub `681f0b8c`) the page offers them in a choice; the
  person's choice is kept in the Workspace's storage (`agent`) and sends go
  to it while it is one of the Workspace's Agents, else to the one beside
  (`agents.beside`). With no Agent the page says so and to start one; with
  Agents but none chosen or beside, it asks to choose. On a DevHub without
  `agents.list` (found by the call's presence) the one beside is the only
  one offered.
- **The review's state** is read before anything acts on it: until the
  page's `hello` is answered what the person does waits (a click asks for
  it again when it was refused, the reason in the banner), and the part
  refuses every request on a review it could not read. `state.set` writes
  only over the state its writer read: a review changed elsewhere since (the
  same folder's page in another Workspace) is refused, read again and said,
  never written over.
- **The Agent** the review goes to (送り先) is a link chip, as DevHub draws
  a place (its `devhub:` link chip): a click, Enter or Space has DevHub
  follow the Agent's `devhub:agent/<id>` link (`links.open`, the
  `openAgent` request), as a chip in DevHub is followed — the Agent shown,
  a closed one reopened, and a link that leads nowhere said by DevHub's own
  notice. On a DevHub without `links.open` (found by the call's presence,
  not a version) it is the same pill, not a link.
- **Comments on an element of DevHub's browser**: 要素 (in the column's
  foot, or the popover's on a narrow page) has DevHub show the Workspace's
  browser and the person pick an element of the page in front with DevHub's
  own picker (`ctx.browser.pickElement`, the `browser.pick` capability the
  `ui` part declares); the page is shown again after, picked or not
  (`pages.show`). The element picked is kept by the part until its comment
  is written or stopped (the snapshot's `picked`): DevHub draws a
  page's frame anew when it is shown again, and the composer opens from it.
  What DevHub answers (the page's URL and title, a selector, an XPath, the
  tag, its text, its box; no picture) is kept with the comment in the review's
  state (`elements`, one id count with the comments on lines), listed under
  ブラウザの要素, and sent as the comments on lines are: pending in the
  review's one message, after them, each marked `ブラウザの要素` with its
  page, CSS selector and XPath; at once in 単発で送る. They are not DevHub's
  own browser comments: they are not in its drawer, and have no pin.
- **Failures**: the page never catches; its global `error` and
  `unhandledrejection` listeners show each failure in its banner and handle
  it (`preventDefault`), so DevHub, which says over a frame what the frame
  leaves unhandled, does not say it again. A refusal of the part (the
  `error` of a `response`) is its sentence, there or where what was refused
  was written (the base's field); anything else is a bug of the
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
- **When it starts**: the manifest lists no `activation`. DevHub starts
  the extension the first time its page is opened
  (`show_page:statiolake/review-relay`) or one of its commands runs (the
  palette's entry, the task entry), and not before.
- **Its pane** (DevHub's extension API 4, since 0.11.0): レビュー is a pane
  of its own in the Workspace's layout, no longer a tab of the right area.
  `show_page:statiolake/review-relay` (or 差分を開く) opens it right of the
  focused pane, or shows the pane it already has; it is moved, resized,
  zoomed and closed as any pane, and closing it does not end the
  extension. The `page = "always"` / `"on_demand"` line of `settings.toml`
  is gone: DevHub refuses it, so remove it.

  ```toml
  [extensions."statiolake/review-relay"]
  version = "v0.13.0"
  ```
- **API**: `@devhub/api` is pinned to a DevHub commit (`package.json`,
  DevHub `681f0b8c`), and the manifest is written for DevHub's extension
  API 4 (`apiVersion: 4`). This release needs a DevHub with API 4: an older
  one refuses the manifest at install ("written for DevHub's extension API
  4"), and a DevHub with API 4 refuses the releases before 0.11.0.
