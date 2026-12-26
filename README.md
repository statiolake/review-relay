# review-relay

<img src="internal/viewer/assets/icon.svg" width="96" alt="">

Review comments shared live between you and local coding agents. This repository is Review Relay's one home: one core and its front-ends, released from one tag.

- **The viewer** (below): a lightweight, standalone review window — review and diff in one — meant to sit next to a terminal editor such as Vim.
- **VS Code** ([`vscode/`](vscode/README.md)): comments in VS Code's own comment UI (the Marketplace's *Review Relay*, `statiolake.vscode-review-relay`).
- **Neovim** ([`nvim/`](nvim/README.md)): comments on Neovim's buffers.
- **DevHub** (`devhub/`): DevHub's レビュー tab as an extension.

All of them are front-ends of one core, the `review-relay` binary: a workspace has one review, whichever front-end opened it first runs it, and every window, editor and agent of that workspace shares its threads and its reviewed marks. Front-ends that are programs of their own talk to it through `review-relay attach` (JSON lines over a child's stdio); [docs/architecture.md](docs/architecture.md) has the design and the whole API. (The VS Code extension and the Neovim plugin were statiolake/vscode-review-relay, with a comments-only core of their own, up to 0.5; they and their history are merged here.)

- File tree and read-only preview in a native window (the OS WebView; no browser or Electron)
- Add, edit, reply to and delete comments on a line or a dragged range
- Diff mode: pass `git diff` arguments to see only changed files, inline or side by side
- Resolve threads you are done with; they fold away and agents skip them
- Per-file "reviewed" checkboxes; a file that changes afterwards shows only what changed since you reviewed it
- Refreshes automatically while keeping the scroll position
- Agents read and write the same comments through a CLI built into the same binary
- Follows the OS light / dark appearance

## Install

```sh
go install github.com/statiolake/review-relay@latest
```

The window uses cgo, so a C toolchain is required (Xcode Command Line Tools on macOS, where the app talks to Cocoa and WKWebView directly; `gcc`, `libgtk-3-dev` and `libwebkit2gtk-4.0-dev` on Linux; MinGW-w64 on Windows).

Built with `CGO_ENABLED=0`, review-relay has no window but everything else: `--no-window` serves the viewer to a browser, and the agent CLI works. That build needs no C toolchain or WebView libraries and cross-compiles anywhere.

## Usage

```sh
review-relay              # browse the files of the current repository / directory
review-relay HEAD~        # review changes since the previous commit (plus uncommitted work)
review-relay main...HEAD  # review a branch
review-relay --           # plain `git diff` (unstaged changes)
```

### zsh completion

```sh
eval "$(review-relay completion zsh)"   # after compinit, e.g. in ~/.zshrc
```

Flags and agent commands are completed by review-relay itself; everything else is completed by zsh's bundled git completion as `git diff` (revisions, `X..Y`/`X...Y`, `--cached`, `--` pathspecs).

Arguments are passed to `git diff` unchanged. When the diff's new side is the work tree, untracked files are listed as added.

| Option | Description |
| --- | --- |
| `--devtools` | Enable the web inspector |
| `--branch` | View everything the branch changes, uncommitted work included (see below) |
| `--wait` | Return only once the review's window has closed (macOS; see below) |
| `--no-window` | Do not open a window; print the URL to open in a browser (every platform; no app involved) |

`review-relay --branch` reviews everything the branch changes, uncommitted work included: `git diff` from the commit where the branch left its base, which it names when it starts. The base is the one chosen for the branch, else that of its open pull request, else the branch it was cut from: going back from `HEAD`, the first commit this branch did not make itself. In more words:
- a choice (made in DevHub's review, or with `git config branch.<name>.review-relay-base <base>`) is kept with the branch, and goes with it when it is renamed;
- the open pull request's base is asked of `gh`, and its remote-tracking branch (`origin/develop`, say) fetched when GitHub has a newer one: nothing else is moved, and that it could not be is said;
- what a branch made itself is what its reflog says it did, so a branch that has it too (a backup of this one, one cut from it, one it was merged into) is not its parent. Of the branches that have the commit it was cut at, the default branch goes first, then the one the branch's configuration or reflog names. A parent rebased or amended since is compared with where it was then. Without a reflog (a fresh clone, one expired), a branch that has this one's earlier commit reads as its parent: that is said to be a guess, with the others it may be; choose the base where it is wrong;
- on the default branch itself, the remote's.

To compare with another, name it: `review-relay --merge-base BASE`.

### Reviewing changes incrementally

Marking a file reviewed saves a snapshot of its new side. If the file changes later it is unticked, shown with an amber `M•`, and opens as **snapshot → current**: only what changed since you reviewed it. `t` or the clock button switches to the whole diff and back, and ticking the file again reviews it at its new state. If the same content comes back, the mark returns. Line numbers and comments stay those of the current file in both views.

Each diff has its own marks (`--staged` and `--cached` count as the same diff). Moving the old side, for example by rebasing, does not invalidate a mark as long as the file's content is the same. The trash button can clear the current diff's marks.

### macOS: one resident app

On macOS every review is a window of one Review Relay app:

- The first `review-relay` starts the app in the background, detached from the terminal (closing the terminal does not close it), opens the review's window and returns. Later invocations hand their review to the running app and return at once.
- Each review (workspace root + `git diff` arguments) has its own window, titled with the repository name and the diff. Running the same review again, from anywhere in the repository and with equivalent arguments (`--staged` = `--cached`, a trailing `--` is ignored), brings its window forward instead of opening another one. One workspace holds one review, so a different diff of an already open workspace is refused (its window comes forward); close that window first.
- `--wait` blocks until the review's window closes (also by quitting the app) and exits 0, or non-zero if the app died. Use it as an editor-style hook, e.g. in a script that continues once you are done.
- ⌘W closes the review's window: the review stops and agents no longer find it. Its comments are stored, so opening it again restores them. ⌘Q quits the app and every review.
- Closing the last window leaves the app in the Dock. Clicking the Dock icon then reopens the most recent review; **File > Open Recent** lists the last ten.
- Window positions and sizes are remembered per review.
- Each request carries the invoking shell's directory and its `GIT_*` variables (e.g. `GIT_DIR`, `GIT_WORK_TREE`), so the app runs git as that shell would.
- If the running app is another build (you updated the binary), an app with no windows open quits and the new binary starts in its place; an app with windows keeps serving and prints a note to quit it (⌘Q) to pick up the new build. An app too old to understand the request asks you to quit it.
- The app listens on `$TMPDIR/review-relay-<uid>/app.sock` (a directory only you can read) and logs to `app.log` next to it.

On Linux and Windows each `review-relay` is its own window and the command returns when that window closes, as before; `--wait` is accepted and changes nothing.

In the viewer:

- Click a line number, or drag across line numbers, to start a thread. Shift-click extends the selection. ⌘Enter (Ctrl+Enter on other platforms) submits, Esc cancels.
- In a diff, unchanged stretches are folded; click a fold to expand it. A bar in the left margin marks each thread's lines: amber while it waits for the agent, violet once the agent replied.
- **Resolve** at the bottom of a thread marks it done: it shrinks to one line, its margin bar turns gray, and it leaves the Waiting and Answered lists (All still shows it, with **Unresolve** to reopen it). A new reply, from you or the agent, reopens it.
- The right panel lists threads (Waiting / Answered / All) and holds the overall comment. **Copy agent instructions** at its bottom copies what an agent needs to connect.
- Code is syntax highlighted for common languages.

Keyboard (Vim-like normal mode; `?` shows all). `⌘` shortcuts use Ctrl on Linux and Windows; on macOS, Ctrl keeps its text-editing meaning in input fields.

| Keys | Action |
| --- | --- |
| `j` `k`, `gg` `G`, `Ctrl-d` `Ctrl-u` | Move the current line (counts work: `5j`) |
| `{` `}` | Previous / next file |
| `[` `]` | Previous / next change |
| `Ctrl-p` `Ctrl-n` | Previous / next thread across files, following the panel filter (resolved threads only under All) |
| `V` | Select lines |
| `a` | Add a thread on the current line or selection |
| `r` `e` `x` `dd` | On the current line's thread: reply / edit a comment / delete a comment / delete the whole thread (several threads or comments are numbered to choose) |
| `s` | Resolve the current line's thread, or reopen a resolved one |
| `zo` `zc` `zR` `zm` | Show / hide the thread on the current line (a resolved thread expands first); show / hide all |
| `Space` | Toggle reviewed for the file |
| `v` | Mark reviewed and open the next file to review |
| `t` | On a file changed since review: those changes / the whole diff |
| `/` or `⌘F`, then `n` `p` | Find in file; Enter accepts, `n` / `p` step through matches |
| `⌘E` | Go to file (fuzzy) |

Comments always belong to lines of the current file; the diff is only a visual aid. A workspace has one review: a window joins the review an editor or DevHub runs for it (and runs it while open when none does), and windows of different diffs of one workspace share its comments.

App shortcuts on macOS: ⌘W closes the review, ⌘Q quits Review Relay, ⌘M minimizes; File > Open Recent reopens a past review.

## Connect a coding agent

Use **Copy Agent Instructions** and paste the result into the agent's chat. Agents use the same executable:

```text
review-relay comments list [--path PATH] [--unresolved]
review-relay comments add --path PATH --line N [--end-line N] --body TEXT
review-relay comments reply COMMENT_ID --path PATH --line N [--end-line N] --body TEXT
review-relay comments resolve COMMENT_ID
review-relay comments unresolve COMMENT_ID
review-relay comments remove COMMENT_ID
review-relay comments clear
review-relay navigate --comment COMMENT_ID
review-relay navigate --path PATH --line N [--end-line N]
```

The CLI finds the running review from the current directory (or `--workspace`): a viewer window's, an editor's or `review-relay serve`'s. Paths are relative to the workspace root and line numbers are zero-based. A reply moves its whole thread to the given location and reopens it if it was resolved. A resolved thread's root comment has `"resolved": true`; `--unresolved` lists only open threads.

The HTTP API (`/health` and `/v1/…`, listed in [docs/architecture.md](docs/architecture.md)) listens only on `127.0.0.1` and rejects requests from browsers or with a foreign `Host` header; a window's page talks to a proxy of its own.

## Front-ends: `review-relay attach`

```text
review-relay attach [--workspace PATH] [--no-start]   JSON lines on stdin/stdout carrying the review's API
review-relay serve [--workspace PATH]                 run the review with no window until interrupted
review-relay version
```

`attach` joins the review running for the workspace or runs one while attached, and reaches the next one when it goes away. Besides the comments, it carries what a diff front-end needs, for any diff of the workspace named per request (`scope=["--branch"]`, `["HEAD"]`, `["X"]`, `["--merge-base","X"]`, the right side always the work tree; or `args=` with any `git diff` arguments): the changed files with statuses, renames, untracked files and line counts, the base, a file's view with both line numbers, reviewed marks per diff with their snapshots, what changed since, and marks imported from git blobs. See [docs/architecture.md](docs/architecture.md).

## Data

Reviews are stored outside the workspace, in `<user config dir>/review-relay/workspaces/<hash>/`, so they never end up in a commit: the comments, the viewer's layout and each diff's reviewed marks with their snapshots. The first time a workspace is opened, the review the editors kept in their own core's directory (`<user config dir>/vscode-review-relay/workspaces/<hash>/`, up to 0.5) is taken in once; neither is moved or deleted. If the stored data is corrupted, the review refuses to start and names the file to move away.

## Development

```sh
go test ./...                     # the core and the viewer (CGO_ENABLED=0 without WebView libraries)
scripts/build-bins.sh             # the core without cgo for every platform, into bin/
scripts/build-bins.sh --check     # two builds, apart, must be the same bytes
(cd vscode && npm ci && npm test) # the VS Code extension (builds the core into vscode/bin/)
nvim/tests/run.sh                 # the Neovim plugin, headless (NVIM=… for another Neovim)
```

`bin/` is not committed. A `v*` tag (the version of `main.go` and `vscode/package.json`) runs `.github/workflows/release.yml`: `scripts/release-assets.sh` builds the core for every platform, the VSIX and, once `devhub/manifest.json` exists, `devhub-extension.tgz` (`scripts/devhub-extension.sh`), with `SHA256SUMS`, and publishes them as the tag's release. The same workflow can be started by hand on the default branch's newest commit, once its CI is green (Actions > Release > Run workflow, with `version` = `vX.Y.Z`): it makes the tag itself, last, with the commit's subject as the release notes. `dry_run`, on by default, builds and checks everything and publishes nothing.

## License

MIT; see [LICENSE](LICENSE).

The bundled [highlight.js](https://highlightjs.org/) (`internal/viewer/assets/highlight/`) is distributed under the BSD 3-Clause License; see the `LICENSE` file in that directory.
