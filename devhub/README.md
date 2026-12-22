# Review Relay for DevHub

The extension's parts: `src/machine` runs the core; `src/ui` serves the
review page, `page/` with `src/view/`: a surface of DevHub, made of the parts
DevHub serves its frames (`/.devhub/parts.css` and `parts.js`), speaking
`src/ui/frame.ts`'s messages.

- **Bundle** (CI and the release): `scripts/devhub-bundle.sh` builds `dist/`
  with esbuild alone; `@devhub/api` stays external, so no token and no
  private dependency is fetched.
- **Local development**: `pnpm install` fetches `@devhub/api` (a git
  dependency on `statiolake/devhub`, private), then `pnpm run check` (tsc),
  `pnpm test` and `pnpm run build`. `tsc` and the tests need the real
  `@devhub/api` and are not run in CI.
- **The page's width** (`src/view/layout.ts`): under 520 px one column, the
  list of files or the file, with a bar at the foot; from there the file,
  the list beside it from 720 px and over it before; from 900 px the
  comments too, while the code keeps 560 px. A list that has no column opens
  over the page from its button, the same element. `C` shows the comments
  or puts them away at every width.
- **One state, one draw**: `src/view/state.ts` is what the page shows with
  the model (`src/page/`, no DOM); `change` changes it and draws the page once
  (`main.ts`). An element is described whole (`dom.ts`) and what is there is made
  that, so it keeps its focus, its scroll and its transitions. A press says
  by `data-do` which command it runs (`commands.ts`); a command's name and its keys
  (`keys.ts`) are the tooltip, the menu's row and the list of keys.
- **A press** is drawn at once and answered after: the model
  (`src/page/review.ts`) lays what was pressed over the review the
  part told last until the part answers it; refused, it is taken back and
  the sentence said by DevHub's notice, or in the dialog that sends. Nothing
  is shown as sent before the Agent has it. The part tells what a request changed
  before it answers it. Views are kept by their base and content, those beside the
  one shown read ahead. A file that changed while it is on screen says so, and is
  replaced when the person asks.
- **The code** (`src/view/code.ts`, `rows.ts`): only the lines in sight are in the
  document; the numbers stay and the code goes sideways (`…` has the lines
  wrap instead); what changed in a changed line is marked in it. It is coloured
  in the `ui` part, a Worker, and drawn plain until the colours are here.
- **Drafts**: words written and not added stay at their place (lines, a
  comment edited, an element) when another line or file is pressed or with
  Esc, listed as 下書き; やめる throws them away, and 元に戻す has them back. The
  part keeps them, and where the person was, in the Workspace's storage.
- **A comment** is where its lines are now (the core's `POST /v1/locate`), and says
  when they changed since it was written.
- **What the branch is compared with** is one control: the core's `--branch` base
  (the one chosen for the branch, else its open pull request's, else the branch it was
  cut from) with how it was chosen and what may be wrong with it, the others
  there are, what is not committed, and last any branch, tag or commit by some letters of
  its name (`GET /v1/revisions`). The choice is the core's to keep (`PUT /v1/base`).
  再読込 finds the base anew.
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
  page's `hello` is answered there is nothing to press (refused, the page says
  why and reads it again on a press), and the part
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
- **Comments on an element of DevHub's browser**: the button over the
  comments has DevHub show the Workspace's
  browser and the person pick an element of the page in front with DevHub's
  own picker (`ctx.browser.pickElement`, the `browser.pick` capability the
  `ui` part declares); the page is shown again after, picked or not
  (`pages.show`). The element picked is kept by the part until its comment
  is written or stopped (the snapshot's `picked`), and the composer opens from it.
  What DevHub answers (the page's URL and title, a selector, an XPath, the
  tag, its text, its box; no picture) is kept with the comment in the review's
  state (`elements`, one id count with the comments on lines), listed under
  ブラウザの要素, and sent as the comments on lines are: pending in the
  review's one message, after them, each marked `ブラウザの要素` with its
  page, CSS selector and XPath; at once when comments are sent one by one. They are not DevHub's
  own browser comments: they are not in its drawer, and have no pin.
- **Failures**: the page never swallows one. A refusal of the part (the
  `error` of a `response`) is a sentence, said where it happened (the list, the
  file, the dialog) or by DevHub's notice (`say`); anything else is a bug of the
  page, left to DevHub, which says over a frame what the frame leaves unhandled.
- **Tests**: `test/page.test.ts` draws `page/` in Google Chrome (Playwright's
  `chrome` channel, or the browser `CHROME` names) with a fake part, and DevHub's parts by the few rules the layout stands on.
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
