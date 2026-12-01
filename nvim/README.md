# Review Relay for Neovim

A Neovim plugin over Review Relay's core: `lua/review_relay` and `plugin/review_relay.lua`, the front-end in Neovim of the review every front-end of a workspace shares (the viewer, VS Code, DevHub, agents). It moved here from statiolake/vscode-review-relay as it was; it ran inside DevHub's GUI, which no longer hosts Neovim, so whether it stays maintained is open. lazy.nvim installs a repository's root as the plugin, so point it at this directory of a checkout (`dir`):

```lua
{
  dir = '~/src/review-relay/nvim', -- a checkout of statiolake/review-relay
  cmd = 'ReviewRelay',
  event = 'VeryLazy', -- join a review already running for the directory
  keys = {
    { '<Leader>R', '<cmd>ReviewRelay<CR>', desc = 'Review Relay: panel' },
    { '<Leader>rc', ':ReviewRelay comment<CR>', mode = { 'n', 'x' }, desc = 'Review Relay: comment' },
  },
  -- opts = { ... }, -- require('review_relay').setup(opts); see below
}
```

The plugin runs the core for the platform it is on: `bin/<os>-<arch>/review-relay` of this directory, else of the checkout (`scripts/build-bins.sh host` builds it there, so `build = '../scripts/build-bins.sh host'` with lazy.nvim), else `cmd` (below), e.g. a core from a release (`review-relay-<os>-<arch>.tar.gz`).

- `:ReviewRelay` opens the panel — the files with threads, the threads, the overall comment — joining the review running for the current directory or starting one that stops when Neovim exits. In it: `j`/`k`, `<CR>` open a file or thread (a directory folds, the filter turns), `r` reply, `s` resolve / reopen, `f` filter, `o` overall comment, `R` refresh, `q` close.
- `:ReviewRelay comment` comments on the cursor line, or on a visual range. The comment is written in a markdown buffer in a float under the lines: `<C-s>` or `:w` sends, `q` or `:q` drops it; leaving it keeps the draft.
- On a thread's lines, `r` replies and `s` resolves or reopens (elsewhere they are `r` and `s`). `]r` / `[r` go to the next / previous open thread, across files. `:ReviewRelay reply | resolve | edit | delete | overall | next | prev | refresh | stop` do the same as commands.
- A thread belongs to its file's buffer: it shows in every window on it, a window in diff mode too, follows your edits (and tells the review where its lines went), and a reply or an agent's comment shows at once. A buffer that is no file of the work tree (an old revision's scratch buffer) takes no comments, and says so.
- In DevHub's GUI (with [devhub.nvim](https://github.com/statiolake/devhub.nvim)), a thread is a card under its last line — the comments in markdown, who wrote them, Reply and Resolve with their keys — and the panel is drawn. Elsewhere a thread is virt_lines under its last line and a sign, and the panel is the same buffer as text; everything works the same.

```lua
require('review_relay').setup {
  cmd = nil,            -- the core's executable; nil: bin/<os>-<arch>/review-relay of nvim/ or of the checkout
  auto_attach = true,   -- join a running review at startup and on :cd (never starts one)
  author = nil,         -- your name; nil: git config user.name
  width = 54,           -- the panel's width
  thread_keys = { reply = 'r', resolve = 's' }, -- on a thread's lines; false: none
  keys = { next = ']r', prev = '[r' },           -- in the review's file buffers; false: none
  notify = true,        -- a notification when the agent answers
  colors = { agent = 'Function', human = 'DiagnosticInfo', waiting = 'DiagnosticWarn', resolved = 'Comment', ok = 'DiagnosticOk' },
}
```

Neovim 0.9 or later.

## Tests

`tests/run.sh` (`NVIM=…` for another Neovim) builds the core from the checkout and runs the plugin against it, headless.
