# Architecture: one core, its front-ends

Review Relay is a review shared between a person and coding agents: threads
on lines of a workspace's files, an overall comment, resolve / reopen, the
workspace's diffs with "reviewed" marks, and a live view of what the other
side wrote. This repository is its one home: the **core** (Go, the root
package and `internal/`) and its **front-ends**:

| Directory | What |
| --- | --- |
| the root package, `internal/` | the core: one `review-relay` binary — the review server, the agent CLI, `attach`, `serve` — and the standalone viewer's window |
| `internal/viewer`, `internal/app`, `internal/macapp`, `window_*.go` | the standalone viewer: a window (WebView; the resident app on macOS) or a browser, a front-end of the core like the others |
| `vscode/` | the VS Code extension (comments in VS Code's own UI) |
| `nvim/` | the Neovim plugin (comments on buffers) |
| `devhub/` | DevHub's extension: a `machine` part running the core, a `ui` part drawing it |

```
                 agents ── review-relay comments … (CLI) ──┐
                                                           ▼
 viewer window ─ page ─▶ its proxy ──────── HTTP ──▶ review server
 VS Code ─ spawn ──▶ review-relay attach ── HTTP ──▶  (one per workspace root:
 Neovim  ─ jobstart ▶ review-relay attach ─ HTTP ──▶   comments, diffs, marks,
 DevHub  ─ machine part ▶ review-relay attach ─────▶   store, events)
```

The VS Code extension and the Neovim plugin had a comments-only core of
their own (statiolake/vscode-review-relay, up to 0.5); it is merged back
here, and that repository's history with it (`git log --follow vscode/`).

## One review per workspace root

A **workspace root** is the top of the git work tree containing a
directory (as git finds it, `workspace.Root`), else the directory itself.
Each root has one review server at a time, whoever started it: the first
front-end to open the root runs it in its own process (a viewer window, an
`attach` child of an editor or of DevHub, `review-relay serve`), the others
join it, and when the process running it goes away the others reach the
next one, or run it (`host.Link`). So every window, editor and agent of a
root sees the same threads and the same marks.

- `internal/session`: how a review is found. A running server writes a
  descriptor (`$TMPDIR/review-relay/sessions/<hash of root>.json`, version
  3), created exclusively, so a root has one server. The CLI picks the
  deepest root containing its directory (or `--workspace`, or `--endpoint`
  / `REVIEW_RELAY_ENDPOINT`); front-ends look their root up exactly.
- `internal/host`: runs a root's review, and links a front-end to it. The
  review is stored outside the workspace, so it never ends up in a commit,
  in `<user config dir>/review-relay/workspaces/<hash of root>/`: the
  threads (`state.json`), the viewer's preferences (`viewer.json`) and each
  diff's marks (`reviews/<hash of the diff>/`: `marks.json` and the
  snapshots). The editors' own core kept its threads in
  `<user config dir>/vscode-review-relay/workspaces/<hash>/state.json`; the
  first time a root is opened, that review is taken in (copied if the root
  has none here, else its threads added by id and its overall comment
  taken if there is none), once; neither file is moved or deleted
  (`openStore`, the one place this choice is made).
- `internal/review`: the threads and their rules (a reply moves its thread
  and reopens it; only roots resolve; ids, paths and lines validated), and
  the store that writes every change before announcing it.
- `internal/workspace`: what is shown — the files of the root, or of a diff
  (`git diff` arguments; the right side the work tree, or what the
  arguments say), with statuses, renames' old paths, untracked files as
  added, line counts and each file's content id (its git blob id); a
  file's view (every line, its change drawn in place, both line numbers; an
  unchanged file as it is); a snapshot against now; the base a branch is
  compared with (`base.go`: the one chosen for it, kept as
  `branch.<name>.review-relay-base` in the repository's configuration, else
  its open pull request's, asked with `gh` and fetched when this clone's is
  not GitHub's, else the branch it was cut
  from). The branch it was cut from is found from the branch's own reflog
  and history: the walk goes back over the commits the branch made to the
  first it did not. The branches and the configuration are read with two
  commands each time, and what follows from them is remembered while they
  stay as they are; what GitHub said is held for five minutes, or until the
  review is read again (`reread`). A server does not wait for GitHub: the
  base is told as known (`asking`), and its answer is a `state` event. The
  other bases there are to compare with come along (`others`), and what
  could not be known is told (`doubt`). What it says to a person is a
  `Sentence`: a code and its values beside the English, for a front-end in
  another language.
- `internal/server`: one loopback HTTP API under `/v1/` for every client
  (below). It serves no page, so every browser `Origin` is refused, as is
  a foreign `Host` (DNS rebinding).
- What a comment is on is kept as text (`review.Anchor`: the lines, three
  around them each way, the file's content then), and found with it on every
  read: where that text is, the place with most of the lines around it, then
  the nearest. Nothing found is written, so text that comes back finds its
  comment again. While the file is still the one a location was given
  against, the location holds: an editor moves threads with a buffer it has
  not saved.
- `internal/cli`: the agent commands (`comments list|add|reply|resolve|
  unresolve|remove|clear`, `navigate`, `health`).

## Diffs are per request, marks per diff

A server is not tied to a diff: each request about files names its own, so
windows with different diffs, an editor and DevHub share one review.

- `scope=<JSON array>`: a front-end's scope, a diff whose right side is
  always the work tree, in one of four forms — `["--branch"]` (what the
  branch changes, uncommitted work included), `["HEAD"]` (what is not
  committed), `["X"]` (from `X`: a branch, from where this one left it, as
  `--branch`'s base is taken; any other revision, from it as it is),
  `["--merge-base","X"]` (from the merge base of `X` and `HEAD`, whatever
  `X` is). A branch only a remote has needs no remote's name. Anything
  else — a range `X..Y` or
  `X...Y`, `--cached`, other flags, pathspecs — is refused with a sentence
  saying what to write (`workspace.ParseScope`), and so is a name that is
  no branch, tag or commit.
- `args=<JSON array>`: any `git diff` arguments (the viewer's command
  line); `null` is file mode.
- neither: file mode (every file of the root, as it is).

`--branch` is resolved to `--merge-base <base>` before anything else, so
its marks are those of that diff (the viewer's `--branch` and a scope's
share them). Marks are kept per diff (`workspace.DiffKey`: the root and the
normalized arguments, `--staged` = `--cached`): a file's mark is the id of
the content it had when marked plus a snapshot of it. A file whose content
moved on is "changed" and is drawn against its snapshot; it is "viewed"
again when the content comes back; a mark is kept for a file that leaves
the diff, for when it returns; moving the old side (a rebase) does not
invalidate a mark.

## The viewer is a front-end

A viewer window's page talks to a small loopback proxy of the window's own
(`internal/viewer`), not to the review server: the proxy serves the page,
adds the window's diff (`args=`) to each API call, drops the page's
`Origin`, and follows the review (`host.Link`) — so a window joins a review
an editor or DevHub runs, keeps working when that one goes away, and a
window that ran the review hands it on when it closes. The page is the same
client of `/v1/` as every other.

## Why one Go binary

`review-relay` is the server, the viewer, the front-ends' `attach` and the
agent CLI in one executable:

- Agents run it from a shell, so it must be a native command; the server
  and `attach` come with it at no cost, and one binary means one version
  on both ends of every pipe.
- Built without cgo (`scripts/build-bins.sh`) it has everything but the
  window, cross-compiles from anywhere, and nobody who installs a
  front-end needs Go or Node. The build is reproducible (no cgo,
  `-trimpath`, no VCS stamp, stripped, one pinned Go release):
  `scripts/build-bins.sh --check` builds twice, apart, and compares, as CI
  does. `bin/` is not committed: a release builds it from its tag.

## The boundary: `review-relay attach`

A child process speaking JSON lines that carry the HTTP API and the event
stream. Every front-end that is a program of its own uses it, so none
needs an HTTP client, discovery or a server lifecycle:

- it **joins** the review already running for the folder (a viewer window,
  another editor, `review-relay serve`), or **runs** one in its own process
  until its stdin closes — so a review is never left running by a
  front-end that quit;
- when the review it uses goes away, it reaches the next one or starts it,
  and says so (`attached`, then a `state` event);
- `--no-start` only joins.

```
stdin   {"id":1,"method":"GET","path":"/v1/files?scope=%5B%22--branch%22%5D"}
        {"id":2,"method":"PUT","path":"/v1/reviewed?scope=…","body":{"files":[{"path":"a.go","hash":"…"}]}}
stdout  {"type":"attached","endpoint":"http://127.0.0.1:…","root":"/repo","owner":true,"session":{…}}
        {"type":"response","id":1,"status":200,"body":{…}}
        {"type":"event","name":"state","data":{}}
        {"type":"error","message":"…"}          (then it exits)
```

Each request is `{id, method, path, body?}` (`path` with its query,
URL-encoded); each answer `{type:"response", id, status, body}` with the
HTTP status and JSON body (`{"error": "…"}` on failure; 503 while the
review is reached again). Requests are answered concurrently, so match
answers by `id`.

| Request | |
| --- | --- |
| `GET /v1/session` | `{ root, layout, diff, diffArgs }` (the diff the query names; also in `attached`) |
| `GET /v1/files` | `{ files, reviewed, diff, operation, listing }`: each file `{ path, oldPath?, status, hash, added?, deleted?, untracked?, viewed? }` — `status` a git letter (A M D R C T U), `hash` the new side's blob id (or `deleted`), `added`/`deleted` line counts (absent for a binary file), `untracked` a file git does not know (status A), `viewed` `"viewed"` or `"changed"` (since it was marked) or absent; `reviewed` every mark of the diff, `path → id`, a file's that left the diff too; `diff` `{ args, base }` (`args` as git runs them, `--branch` resolved; `base` `{ name, commit, by, pullRequest?, tied?, rewritten?, asking?, guess?, others?, doubt? }` for one revision or merge base against the work tree, else null: `by` how it was chosen — `choice` (`PUT /v1/base`), `pullRequest` (number `pullRequest`), `nearest` (with `tied` more branches that fit as well), `default` (on the default branch itself) or `name` (the scope's own) — `rewritten` that the base no longer has `commit`, where the branch was cut; `asking` that GitHub is being asked; `guess` that no record says where the branch was made (a clone's, a detached HEAD) and history has other candidates, the first of `others`, the nearest first; `others` up to four more bases, `{ name, by, commits, automatic? }`; and `doubt`, a sentence `{ code, values?, text }`, why the base chosen or a pull request's could not be known or taken), or null in file mode; `operation` what git has not finished (`merge`, `rebase`, `cherry-pick`, `revert`, or empty), a conflicted file being `U`; `listing` this answer's name, which is its content's. `&reread=1` finds `--branch`'s base anew, GitHub asked again |
| `PUT /v1/base` | `{ base }`: the current branch's base from now on, a branch or a revision; empty, the one found. On a detached HEAD it holds while HEAD is on no branch and the server runs |
| `GET /v1/revisions?q=TEXT` | `{ revisions: [{ name, kind, commit, subject }] }`: up to 50 branches (`branch`, `remote`) and tags (`tag`) with TEXT in their name, the newest first; before them the `commit` TEXT names otherwise |
| `GET /v1/view?path=P[&full=1][&listing=L]` | one file, the diff's files not listed again when `listing` has it as it still is (`PUT /v1/reviewed` takes `listing` too): `{ path, status?, oldPath?, changed, sinceReview?, sinceLines?, binary?, notice?, lines, version }`, each line `{ k, o?, n?, t }` (`k` `" "`, `"+"`, `"-"`; `o`/`n` one-based old and new numbers). A file changed since its mark is drawn against the snapshot (`sinceReview`) unless `full=1`: then the whole diff, with `sinceLines` the new side's lines changed since. `changed` false: a file of no change, as it is. `version` changes whenever the view does |
| `PUT /v1/reviewed` | `{ path, hash }` or `{ files: [{ path, hash }, …] }`: mark files viewed with the content seen (`hash` from `/v1/files`; 409 if it moved on since, 400 for a file not in the diff), or clear a mark (`hash: ""`). All or nothing |
| `DELETE /v1/reviewed` | clear every mark of the diff |
| `POST /v1/reviewed/import` | `{ marks: { path: id } }`: marks made elsewhere, `id` a git blob of the repository (its content is copied now) or `"-"` / `"deleted"`; `{ imported, skipped: [{ path, error }] }` |
| `GET /v1/comments` | `{ overall, comments }`; `?path=`, `?resolved=`. A thread is answered where its lines are in the work tree now; its root has `text`, what they said, and `outdated` when they are gone (the location is then the one last given) |
| `POST /v1/locate` | the same for comments a front-end keeps itself, on the diff the query names (`listing` as for a view): `{ comments: [{ id, path, side, start, end, quote, before?, after? }] }` — `side` `new` or `old`, `start`/`end` one-based as a view numbers them, `quote` the lines as a diff, `before`/`after` up to three lines of that side around them — answers `{ comments: [{ id, start, end, outdated? }] }` in that order |
| `POST /v1/comments`, `POST /v1/comments/:id/replies` | add; reply (moves and reopens the thread). `text`, an array, is the lines as the writer sees them where the file may not have them (a buffer not saved). A reply at the thread's own location leaves what its lines said |
| `PATCH /v1/comments/:id` | edit a body |
| `PUT /v1/comments/:id/resolved` | resolve / reopen |
| `PUT /v1/comments/:id/location` | an editor moved the thread's lines: adds nothing, reopens nothing |
| `DELETE /v1/comments/:id`, `DELETE /v1/comments` | delete a comment (a root takes its replies); all |
| `PUT /v1/overall` | the overall comment |
| `DELETE /v1/review` | every comment and the overall comment, and the marks of the diff the query names, if any |
| `POST /v1/import` | comments with their ids (the extension's old workspace state, once); known ids are skipped |
| `POST /v1/navigate` | an agent shows a comment or a location: a `navigate` event to every front-end attached |
| `PUT /v1/layout` | the viewer's diff layout (`inline` / `split`) |
| `GET /v1/instructions` | the agent instructions, with this executable's path |
| `GET /v1/events` | server-sent events: `state` (read again: comments or marks changed), `navigate` |

The diff of every request about files is its query's `scope=` or `args=`
(above). The core does not watch the work tree: a front-end that follows
it (DevHub's, with `std/watch`) asks again when it changes.

The cost: one review per workspace root — a multi-root VS Code window
attaches each file folder separately and keeps the overall comment on the
first; comments live on root-relative paths, so files outside the folders
(untitled documents, other schemes) take none.

## The front-ends

Each turns the review into its own terms and back, and decides nothing
else.

- **The viewer** (`internal/viewer/assets`): file tree, the file or its
  diff (inline or side by side), threads, reviewed marks, Vim-like keys;
  see the README.
- **VS Code** (`vscode/src/`): `relay.ts` is the attach client, `store.ts`
  mirrors the folders' reviews (paths ⇄ document URIs, read again on every
  `state` event) behind the interface the comment UI, tree, Review view and
  cursor commands use. `migration.ts` imports a review an earlier version
  kept in the workspace state. Comments only: diffs are
  [Incremental Diff](https://github.com/statiolake/vscode-incremental-diff)'s
  job there, and a diff that shows a file of the work tree shows its
  threads.
- **Neovim** (`nvim/lua/review_relay/`): `client.lua` is the attach client;
  `init.lua` anchors threads to buffer lines with extmarks and sends their
  moves; `cards.lua` is the look; `panel.lua` the panel; `compose.lua`
  where text is written. It was drawn by DevHub's GUI when DevHub hosted
  Neovim; outside it a thread is Neovim's own virt_lines and a sign, and
  the panel is its text. It is moved here as it was; whether it stays
  maintained is open. Its core is `bin/<os>-<arch>/review-relay` of
  `nvim/`, else of this checkout (`scripts/build-bins.sh host`), else
  `cmd` in `setup()`.
- **DevHub** (`devhub/`): built with pnpm against `@devhub/api`, taken
  from statiolake/devhub at a commit (`devhub/package.json`; the release bundle is esbuild alone, `scripts/devhub-bundle.sh`, with no token). Its
  `machine` part (`devhub/src/machine/`) runs where the Workspace's files
  are: it starts `bin/<os>-<arch>/review-relay attach` from the
  extension's directory as a child of its own (`core.ts`), and answers the
  `ui` part a scope's files, a file's view and the marks (`protocol.ts`:
  the methods, their arguments and answers); while the page is shown it
  follows the folder and the repository's `HEAD` and refs with DevHub's
  `std/watch` (its manifest reads `${root}` and `${git}`, the git
  directories, so a linked worktree is followed too) and the core's
  `state` events, and tells the `ui` part when the followed scope's files
  change. It keeps the front-end's state (scope,
  toggles, comments) in DevHub's `workspace.storage`. Its comments are
  DevHub's (messages to the Agent beside the area), not the core's
  threads, so it draws no `navigate` event. Its `ui` part
  (`devhub/src/ui/`, one bundled file for DevHub's UI part runner, no
  Node) is the page (レビュー), a pane of its own: one `ReviewPage` per
  Workspace's page (`review.ts`), each reaching that Workspace's `machine`
  part (`part("machine", { workspace })`), following while shown
  (`follow`/`unfollow`, `review.changed`); its tree is one `frame` of the
  extension's `page/`, which asks the `ui` part for everything over the
  frame's messages (`frame.ts`: the requests, the events, the snapshot).
  The page is made of the parts DevHub serves its frames
  (`/.devhub/parts.css`, `parts.js`: buttons, rows, menus, dialogs, motion,
  and its theme and the Editor's font); only the rows of a diff are its own
  drawing. What it shows is its model's (`devhub/src/page/`, no DOM): the
  review as told with what was pressed since laid over it until it is
  answered, the views read, the drafts, the rows of the list and of a diff,
  the base's sentences. `devhub/src/view/` is one state (`state.ts`) and one
  `draw` of it (`main.ts`), bundled as `page.js`. The code is coloured by
  the viewer's `highlight.js` in the `ui` part, which is a Worker: a frame may
  start none. The words being written and the place in the review are kept
  in `workspace.storage`. The messages to the
  Agent are worded by the extension's settings (`review_comment`,
  `review_submitted`, `review_question`) and sent with `agents.send`.

## Releases

One tag releases everything (`.github/workflows/release.yml`,
`scripts/release-assets.sh`): the core for every platform
(`review-relay-<os>-<arch>.tar.gz`), the VSIX (`vscode/`, with every
platform's core in `bin/`), and, once `devhub/manifest.json` exists,
`devhub-extension.tgz` (`scripts/devhub-extension.sh`: the manifest, the
built parts and the core for darwin and linux, amd64 and arm64), with
`SHA256SUMS`. The tag is the version: `review-relay version` and
`vscode/package.json`'s.
