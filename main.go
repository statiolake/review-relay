// Command review-relay is Review Relay: the review of a workspace (comment
// threads on lines of its files, its diffs and their reviewed marks) kept by
// a loopback server, its front-ends — the standalone viewer here, and
// `attach` for the VS Code extension, the Neovim plugin and DevHub — and the
// agent CLI.
package main

import (
	"errors"
	"fmt"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	"github.com/statiolake/review-relay/internal/app"
	"github.com/statiolake/review-relay/internal/attach"
	"github.com/statiolake/review-relay/internal/cli"
	"github.com/statiolake/review-relay/internal/host"
	"github.com/statiolake/review-relay/internal/workspace"
)

// version is the release's: vscode/package.json's (vscode/test/manifest.test.ts
// checks it), printed by `review-relay version`.
var version = "0.12.0"

const usage = `Usage:
  review-relay [OPTIONS]                  view the files of the current directory
  review-relay [OPTIONS] [--] DIFF-ARGS   view a diff; DIFF-ARGS are passed to git diff

  Options:
    --devtools    enable the web inspector
    --branch      view everything this branch changes, uncommitted work included:
                  git diff --merge-base with the base of its open pull request
                  (asked with gh), else the nearest branch it was cut from
    --wait        return only once the review's window has closed (macOS; the
                  window always blocks elsewhere)
    --no-window   do not open a window; print the viewer URL to open in a browser

  On macOS one resident app shows every review: the first invocation starts
  it, and each invocation opens (or brings forward) its review's window and
  returns at once.

  A workspace has one review, its comments shared by every window, editor
  and agent of it: a window joins the review an editor or DevHub runs, or
  runs it while open.

  Examples:
    review-relay HEAD~          changes since the previous commit, including uncommitted work
    review-relay main...HEAD    changes on this branch
    review-relay --             unstaged changes (plain "git diff")
    review-relay -- serve       a diff argument named like a command below

Front-ends and services:
  ` + attach.Usage + `

  review-relay serve [--workspace PATH]
  Run the review of PATH's workspace (default: the current directory) with
  no window until interrupted; prints its endpoint and root.

  review-relay version
  Print the version.

` + cli.Usage

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "review-relay:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 && slices.Contains([]string{"-h", "--help", "help"}, args[0]) {
		fmt.Println(usage)
		return nil
	}
	if len(args) == 1 && args[0] == app.ResidentFlag {
		return runResident()
	}
	if len(args) == 1 && (args[0] == "version" || args[0] == "--version") {
		fmt.Println(version)
		return nil
	}
	if len(args) > 0 && args[0] == "attach" {
		dir, rest, err := workspaceFlag(args[1:])
		if err != nil {
			return err
		}
		var opts attach.Options
		for _, a := range rest {
			if a != "--no-start" {
				return fmt.Errorf("attach: unexpected argument %q\n\n%s", a, attach.Usage)
			}
			opts.NoStart = true
		}
		return attach.Run(dir, opts, os.Stdin, os.Stdout)
	}
	if len(args) > 0 && args[0] == "serve" {
		dir, rest, err := workspaceFlag(args[1:])
		if err != nil {
			return err
		}
		if len(rest) > 0 {
			return fmt.Errorf("serve: unexpected argument %q", rest[0])
		}
		return serveReview(dir)
	}
	if isAgentCommand(args) {
		return cli.Run(args, os.Stdout)
	}

	opts := map[string]bool{}
	for _, f := range cli.ViewerOptions {
		opts["--"+f.Name] = false
	}
	for len(args) > 0 {
		if _, ok := opts[args[0]]; !ok {
			break
		}
		opts[args[0]] = true
		args = args[1:]
	}
	var diffArgs []string // nil: file mode
	if len(args) > 0 {
		diffArgs = args
		if args[0] == "--" {
			diffArgs = args[1:]
		}
	}
	if opts["--branch"] {
		if len(args) > 0 {
			return errors.New("--branch takes no diff arguments; use --merge-base BASE to name the base")
		}
		ws, err := workspace.Open(".", []string{workspace.BranchFlag})
		if err != nil {
			return err
		}
		base, err := ws.Base()
		if err != nil {
			return err
		}
		fmt.Fprintf(os.Stderr, "review-relay: compared with %s (%s); to compare with another: --merge-base BASE\n", base.Name, base.How())
		diffArgs = ws.DiffArgs
	}
	if opts["--no-window"] {
		return serve(diffArgs)
	}
	return openWindow(opts["--devtools"], opts["--wait"], diffArgs)
}

// isAgentCommand reports whether args, after the agent's global flags, start
// with an agent command.
func isAgentCommand(args []string) bool {
	for i := 0; i < len(args); i++ {
		a := strings.TrimLeft(args[i], "-")
		switch {
		case !strings.HasPrefix(args[i], "-"):
			return slices.Contains(cli.Commands, args[i])
		case a == "endpoint" || a == "workspace":
			i++ // skip the value
		case strings.HasPrefix(a, "endpoint=") || strings.HasPrefix(a, "workspace="):
		default:
			return false
		}
	}
	return false
}

// workspaceFlag takes --workspace PATH out of args; PATH defaults to the
// current directory.
func workspaceFlag(args []string) (dir string, rest []string, err error) {
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--workspace" && i+1 < len(args):
			dir = args[i+1]
			i++
		case strings.HasPrefix(args[i], "--workspace="):
			dir = strings.TrimPrefix(args[i], "--workspace=")
		default:
			rest = append(rest, args[i])
		}
	}
	if dir == "" {
		dir, err = os.Getwd()
	}
	return dir, rest, err
}

// serveReview runs the review of dir's workspace with no window until
// interrupted (`review-relay serve`).
func serveReview(dir string) error {
	ws, err := workspace.OpenEnv(dir, nil, nil)
	if err != nil {
		return err
	}
	r, err := host.Start(ws)
	if err != nil {
		return err
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	fmt.Printf("%s\t%s\n", r.Endpoint, r.Root)
	var fatal error
	select {
	case fatal = <-r.Failed():
	case <-signals:
	}
	return errors.Join(fatal, r.Close())
}

// startReview opens the review of the current directory in this process.
func startReview(diffArgs []string) (*app.Review, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	ws, _, err := app.Resolve(cwd, diffArgs, nil)
	if err != nil {
		return nil, err
	}
	return app.Start(ws)
}

// serve runs the viewer without a window until interrupted (--no-window).
func serve(diffArgs []string) error {
	r, err := startReview(diffArgs)
	if err != nil {
		return err
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	fmt.Println(r.URL())
	var fatal error
	select {
	case fatal = <-r.Failed():
	case <-signals:
	}
	return errors.Join(fatal, r.Close())
}
