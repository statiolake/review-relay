package host

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/statiolake/review-relay/internal/review"
	"github.com/statiolake/review-relay/internal/session"
	"github.com/statiolake/review-relay/internal/workspace"
)

func useTempConfig(t *testing.T) string {
	t.Helper()
	session.Dir = t.TempDir()
	config := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", config) // Linux
	t.Setenv("HOME", config)            // macOS: ~/Library/Application Support
	dir, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func open(t *testing.T, root string) *workspace.Workspace {
	t.Helper()
	ws, err := workspace.Open(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	return ws
}

func add(t *testing.T, s *review.Store, line int, body string) review.Comment {
	t.Helper()
	c, err := s.Add(review.CommentInput{Location: review.Location{Path: "a.txt", Line: line}, Body: body, Source: review.SourceHuman})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func comments(t *testing.T, root string) []string {
	t.Helper()
	dir, _ := DataDir(root)
	s, err := review.Open(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	var bodies []string
	for _, c := range s.Snapshot().Comments {
		bodies = append(bodies, c.Body)
	}
	return bodies
}

func TestTheEditorsReviewIsTakenInOnce(t *testing.T) {
	config := useTempConfig(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	editorsFile, _ := editorsStateFile(root)
	if !strings.HasPrefix(editorsFile, filepath.Join(config, "vscode-review-relay")) {
		t.Fatalf("editors' file %s", editorsFile)
	}
	editors, _ := review.Open(editorsFile)
	shared := add(t, editors, 0, "shared")
	editors.SetOverall("the editors' overall")

	// The viewer's review of the root has the shared thread (both began
	// from one copy) and one of its own.
	dir, _ := DataDir(root)
	viewer, _ := review.Open(filepath.Join(dir, "state.json"))
	if _, err := viewer.Import([]review.Comment{shared}); err != nil {
		t.Fatal(err)
	}
	add(t, viewer, 1, "viewer's")
	add(t, editors, 2, "editors'")

	r, err := Start(open(t, root))
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if got := strings.Join(comments(t, root), ","); got != "shared,viewer's,editors'" {
		t.Fatalf("merged: %s", got)
	}
	if _, err := os.Stat(editorsFile); err != nil {
		t.Fatalf("the editors' file went: %v", err)
	}

	// Once only: a later change there is not taken.
	add(t, editors, 3, "later")
	r, err = Start(open(t, root))
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if n := len(comments(t, root)); n != 3 {
		t.Fatalf("taken in again: %d comments", n)
	}
	s, _ := review.Open(filepath.Join(dir, "state.json"))
	if s.Snapshot().Overall != "the editors' overall" {
		t.Fatalf("overall %q", s.Snapshot().Overall)
	}
}

func TestTheEditorsReviewIsCopiedWhenTheViewerHasNone(t *testing.T) {
	useTempConfig(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	editorsFile, _ := editorsStateFile(root)
	editors, _ := review.Open(editorsFile)
	add(t, editors, 0, "kept")
	r, err := Start(open(t, root))
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if got := comments(t, root); len(got) != 1 || got[0] != "kept" {
		t.Fatalf("not copied: %v", got)
	}
}

func TestACorruptedEditorsReviewIsLeftAlone(t *testing.T) {
	useTempConfig(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	editorsFile, _ := editorsStateFile(root)
	os.MkdirAll(filepath.Dir(editorsFile), 0o700)
	os.WriteFile(editorsFile, []byte("{nope"), 0o600)
	r, err := Start(open(t, root))
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if content, _ := os.ReadFile(editorsFile); string(content) != "{nope" {
		t.Fatalf("the editors' file changed: %q", content)
	}
}

func TestStartRefusesASecondReviewAndACorruptedOne(t *testing.T) {
	useTempConfig(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	r, err := Start(open(t, root))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Start(open(t, root)); err != session.ErrRunning {
		t.Fatalf("second review: %v", err)
	}
	r.Close()

	dir, _ := DataDir(root)
	os.MkdirAll(dir, 0o700)
	os.WriteFile(filepath.Join(dir, "state.json"), []byte("{nope"), 0o600)
	if _, err := Start(open(t, root)); err == nil || !strings.Contains(err.Error(), "move the file away") {
		t.Fatalf("a corrupted review: %v", err)
	}
}

func TestNoStartOnlyLinksToARunningReview(t *testing.T) {
	useTempConfig(t)
	root, _ := filepath.EvalSymlinks(t.TempDir())
	if _, err := Connect(root, LinkOptions{NoStart: true}); err == nil {
		t.Fatal("linked with no review running")
	}
	owner, err := Connect(root, LinkOptions{})
	if err != nil || !owner.Owner() {
		t.Fatalf("owner: %v", err)
	}
	defer owner.Close()
	other, err := Connect(root, LinkOptions{NoStart: true})
	if err != nil || other.Owner() || other.Endpoint() != owner.Endpoint() {
		t.Fatalf("joined: %v", err)
	}
	other.Close()
}
