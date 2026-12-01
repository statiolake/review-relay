// Package app is the resident macOS app's platform-independent core: the
// request protocol spoken over its UNIX socket, the single-instance logic,
// the set of open reviews and the recent list. The Cocoa windows themselves
// live in internal/macapp; tests drive the core with a fake UI.
package app

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/statiolake/review-relay/internal/workspace"
)

// Spec identifies one review: the workspace root and the `git diff`
// arguments (nil selects file mode). Two requests with the same Spec share
// one window.
type Spec struct {
	Root     string   `json:"root"`
	DiffArgs []string `json:"diffArgs"`
}

// NormalizeDiffArgs is workspace.NormalizeDiffArgs: equivalent
// invocations find the same window.
func NormalizeDiffArgs(args []string) []string { return workspace.NormalizeDiffArgs(args) }

// Key is the identity of a review; equal Keys mean the same window, and the
// same diff (with the same reviewed marks) for every front-end.
func (s Spec) Key() string { return workspace.DiffKey(s.Root, s.DiffArgs) }

// FrameName names the saved window frame of this review.
func (s Spec) FrameName() string {
	sum := sha256.Sum256([]byte(s.Key()))
	return "review-relay " + hex.EncodeToString(sum[:8])
}

// Title is the window title: the repository name and the diff, if any.
func (s Spec) Title() string {
	title := filepath.Base(s.Root)
	if s.DiffArgs != nil {
		title += " — git diff " + strings.Join(s.DiffArgs, " ")
	}
	return title
}

// MenuTitle is the Open Recent entry: the title plus where the repository
// is, with the home directory abbreviated.
func (s Spec) MenuTitle() string {
	dir := s.Root
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if dir == home {
			dir = "~"
		} else if rest, ok := strings.CutPrefix(dir, home+string(filepath.Separator)); ok {
			dir = "~" + string(filepath.Separator) + rest
		}
	}
	return s.Title() + "  (" + dir + ")"
}

func (s Spec) clone() Spec { return Spec{Root: s.Root, DiffArgs: slices.Clone(s.DiffArgs)} }
