// Package host runs a review — a workspace root's stored comments and its
// diffs' reviewed marks behind its loopback server, published so that every
// front-end and agent finds it — and links a front-end to the review of a
// root: the one running, or one it runs itself, and the next one when that
// goes away.
package host

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"

	"github.com/statiolake/review-relay/internal/review"
	"github.com/statiolake/review-relay/internal/server"
	"github.com/statiolake/review-relay/internal/session"
	"github.com/statiolake/review-relay/internal/workspace"
)

// DataDir is where root's review lives, outside the workspace so that it
// never ends up in a commit: the comments (state.json), the viewer's
// preferences (viewer.json) and each diff's reviewed marks (reviews/).
func DataDir(root string) (string, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(config, "review-relay", "workspaces", key(root)), nil
}

// editorsStateFile is where the editors' own core (vscode-review-relay up
// to 0.5) kept root's review.
func editorsStateFile(root string) (string, error) {
	config, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(config, "vscode-review-relay", "workspaces", key(root), "state.json"), nil
}

func key(root string) string {
	sum := sha256.Sum256([]byte(root))
	return hex.EncodeToString(sum[:8])
}

// editorsMerged marks a data directory that has taken in the editors' review.
const editorsMerged = "merged-vscode-review-relay"

// openStore opens root's one review. It is the viewer's (state.json in
// DataDir). The editors kept a review of their own while they had a core
// of their own; the first time a root is opened here, that review is taken
// in: copied when this one does not exist yet, else its threads added
// (ids kept, known ones skipped) and its overall comment taken when this
// one has none. Neither file is moved or deleted; an unreadable editors'
// file is left alone and the review starts from what is here.
func openStore(dir, root string) (*review.Store, error) {
	store, err := review.Open(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil, fmt.Errorf("%w\nmove the file away to start with an empty review", err)
	}
	marker := filepath.Join(dir, editorsMerged)
	if _, err := os.Stat(marker); !errors.Is(err, fs.ErrNotExist) {
		return store, nil
	}
	file, err := editorsStateFile(root)
	if err != nil {
		return store, nil
	}
	if _, err := os.Stat(file); err != nil {
		return store, nil
	}
	editors, err := review.Open(file)
	if err != nil {
		return store, nil
	}
	theirs := editors.Snapshot()
	if _, err := store.Import(theirs.Comments); err != nil {
		return store, nil // not a valid review together: left apart
	}
	if store.Snapshot().Overall == "" && theirs.Overall != "" {
		if err := store.SetOverall(theirs.Overall); err != nil {
			return nil, err
		}
	}
	if err := os.WriteFile(marker, []byte(file+"\n"), 0o600); err != nil {
		return nil, err
	}
	return store, nil
}

// Review is one running review.
type Review struct {
	Root     string
	Endpoint string

	srv    *server.Server
	reg    *session.Registration
	served chan error
}

// Start serves the stored review of ws's root and publishes it; ws's
// environment is git's for every request. It fails with session.ErrRunning
// when another process already serves the root.
func Start(ws *workspace.Workspace) (*Review, error) {
	root := ws.Root
	dir, err := DataDir(root)
	if err != nil {
		return nil, err
	}
	store, err := openStore(dir, root)
	if err != nil {
		return nil, err
	}
	prefs, err := server.OpenPrefs(filepath.Join(dir, "viewer.json"))
	if err != nil {
		return nil, fmt.Errorf("%w\nmove the file away to reset the viewer state", err)
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	srv := server.New(ws, store, prefs, filepath.Join(dir, "reviews"), exe)
	endpoint, serve, err := srv.Listen()
	if err != nil {
		return nil, err
	}
	reg, err := session.Register(root, endpoint)
	if err != nil {
		srv.Close()
		return nil, err
	}
	r := &Review{Root: root, Endpoint: endpoint, srv: srv, reg: reg, served: make(chan error, 1)}
	go func() {
		err := serve()
		if !errors.Is(err, http.ErrServerClosed) {
			r.served <- fmt.Errorf("server stopped: %w", err)
		}
		close(r.served)
	}()
	return r, nil
}

// Failed yields the error that stopped the server, if it stops on its own;
// it is closed without a value once Close stops it.
func (r *Review) Failed() <-chan error { return r.served }

// Close unpublishes the review and stops its server. Its comments and marks
// are already on disk, so the next review of the root has them.
func (r *Review) Close() error {
	return errors.Join(r.reg.Close(), r.srv.Close())
}
