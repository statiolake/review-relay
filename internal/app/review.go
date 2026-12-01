package app

import (
	"github.com/statiolake/review-relay/internal/viewer"
	"github.com/statiolake/review-relay/internal/workspace"
)

// Review is one open review window's front-end: the page's server and its
// link to the review of the workspace root, which every window, editor and
// agent of that root shares. The single-window viewer on Linux and Windows
// runs one; the macOS app runs one per window.
type Review struct {
	Spec Spec

	front *viewer.Front
}

// Resolve finds the workspace containing dir and the Spec it would be
// reviewed under. env ("KEY=value") is added to every git command. The
// arguments reach git as given; only the Spec's Key normalises them.
func Resolve(dir string, diffArgs, env []string) (*workspace.Workspace, Spec, error) {
	ws, err := workspace.OpenEnv(dir, diffArgs, env)
	if err != nil {
		return nil, Spec{}, err
	}
	return ws, Spec{Root: ws.Root, DiffArgs: ws.DiffArgs}, nil
}

// Start opens ws's diff in a page linked to the review of its root: the one
// running (another window's, an editor's, DevHub's), else one this process
// runs while the window is open.
func Start(ws *workspace.Workspace) (*Review, error) {
	front, err := viewer.Open(ws)
	if err != nil {
		return nil, err
	}
	return &Review{Spec: Spec{Root: ws.Root, DiffArgs: ws.DiffArgs}, front: front}, nil
}

// URL is the page to load in the review's window.
func (r *Review) URL() string { return r.front.URL() }

// Endpoint is the review's own base URL, the one agents find.
func (r *Review) Endpoint() string { return r.front.Endpoint() }

// Failed yields the error that stopped the window's front-end, if it stops
// on its own; it is closed without a value once Close stops it.
func (r *Review) Failed() <-chan error { return r.front.Failed() }

// Close leaves the review. Its comments are already on disk, so opening the
// same workspace again restores them.
func (r *Review) Close() error { return r.front.Close() }
