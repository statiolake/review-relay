package viewer

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/statiolake/review-relay/internal/host"
	"github.com/statiolake/review-relay/internal/session"
	"github.com/statiolake/review-relay/internal/workspace"
)

func repo(t *testing.T) string {
	t.Helper()
	session.Dir = t.TempDir()
	config := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", config)
	t.Setenv("HOME", config)
	dir, _ := filepath.EvalSymlinks(t.TempDir())
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"add", "-A"}, {"commit", "-qm", "init"}} {
		if args[0] == "add" {
			os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o644)
		}
		cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\ntwo\n"), 0o644)
	return dir
}

func get(t *testing.T, url string, header map[string]string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", url, nil)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func files(t *testing.T, f *Front) []string {
	t.Helper()
	code, body := get(t, f.URL()+"v1/files", nil)
	if code != 200 {
		t.Fatalf("files through the proxy: %d %s", code, body)
	}
	var out struct {
		Files []struct{ Path, Status string }
	}
	json.Unmarshal([]byte(body), &out)
	var list []string
	for _, e := range out.Files {
		list = append(list, e.Status+e.Path)
	}
	return list
}

// The viewer is a front-end like the editors: a window joins the review an
// editor (attach) runs, shows its own diff there, and carries on with the
// next review when that one goes away.
func TestAWindowJoinsTheReviewAnEditorRuns(t *testing.T) {
	dir := repo(t)
	editor, err := host.Connect(dir, host.LinkOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ws, err := workspace.Open(filepath.Join(dir), []string{"HEAD"})
	if err != nil {
		t.Fatal(err)
	}
	f, err := Open(ws)
	if err != nil {
		t.Fatalf("a window of a root an editor serves: %v", err)
	}
	defer f.Close()
	if f.Endpoint() != editor.Endpoint() || !editor.Owner() {
		t.Fatalf("the window runs a review of its own: %s, the editor's %s", f.Endpoint(), editor.Endpoint())
	}
	if code, page := get(t, f.URL(), nil); code != 200 || !strings.Contains(page, "app.js") {
		t.Fatalf("page: %d", code)
	}
	if got := files(t, f); len(got) != 1 || got[0] != "Ma.txt" {
		t.Fatalf("the window's diff: %v", got)
	}
	code, body := get(t, f.URL()+"v1/session", nil)
	if code != 200 || !strings.Contains(body, `"diffArgs":["HEAD"]`) {
		t.Fatalf("session: %d %s", code, body)
	}

	// The editor quits, taking its review: the window runs the next one.
	old := editor.Endpoint()
	editor.Close()
	deadline := time.Now().Add(15 * time.Second)
	for f.Endpoint() == "" || f.Endpoint() == old {
		if time.Now().After(deadline) {
			t.Fatal("the window did not reach the next review")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if got := files(t, f); len(got) != 1 {
		t.Fatalf("after the takeover: %v", got)
	}
}

// An editor attaching after a window finds the review the window runs.
func TestAnEditorFindsTheReviewAWindowRuns(t *testing.T) {
	dir := repo(t)
	ws, err := workspace.Open(filepath.Join(dir), nil)
	if err != nil {
		t.Fatal(err)
	}
	f, err := Open(ws)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sub := filepath.Join(dir, "sub")
	os.Mkdir(sub, 0o755)
	root, err := workspace.Root(sub, nil)
	if err != nil || root != dir {
		t.Fatalf("Root = %q, %v", root, err)
	}
	editor, err := host.Connect(root, host.LinkOptions{NoStart: true})
	if err != nil {
		t.Fatalf("the editor found no review: %v", err)
	}
	defer editor.Close()
	if editor.Endpoint() != f.Endpoint() || editor.Owner() {
		t.Fatalf("two reviews of one root: %s %s", editor.Endpoint(), f.Endpoint())
	}
}

func TestTheProxyGuardsAndPassesNoOrigin(t *testing.T) {
	dir := repo(t)
	ws, _ := workspace.Open(dir, nil)
	f, err := Open(ws)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// Its own page's origin passes (the review behind it refuses any).
	if code, body := get(t, f.URL()+"v1/comments", map[string]string{"Origin": strings.TrimSuffix(f.URL(), "/")}); code != 200 {
		t.Fatalf("own origin: %d %s", code, body)
	}
	if code, _ := get(t, f.URL()+"v1/comments", map[string]string{"Origin": "https://evil.example"}); code != 403 {
		t.Fatalf("foreign origin: %d", code)
	}
	for _, asset := range []string{"app.js", "style.css", "icon.svg", "highlight/highlight.min.js"} {
		if code, _ := get(t, f.URL()+asset, nil); code != 200 {
			t.Fatalf("GET %s: %d", asset, code)
		}
	}
}

// The page's live refresh: the review's events reach it through the proxy.
func TestEventsReachThePageThroughTheProxy(t *testing.T) {
	dir := repo(t)
	ws, _ := workspace.Open(dir, nil)
	f, err := Open(ws)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	resp, err := http.Get(f.URL() + "v1/events")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("events: %v %v", resp, err)
	}
	defer resp.Body.Close()
	lines := make(chan string, 16)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := resp.Body.Read(buf)
			if n > 0 {
				lines <- string(buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()
	nav, err := http.Post(f.Endpoint()+"/v1/navigate", "application/json", strings.NewReader(`{"path":"a.txt","line":1}`))
	if err != nil || nav.StatusCode != 200 {
		t.Fatalf("navigate: %v %v", nav, err)
	}
	nav.Body.Close()
	deadline := time.After(5 * time.Second)
	for got := ""; !strings.Contains(got, "event: navigate"); {
		select {
		case l := <-lines:
			got += l
		case <-deadline:
			t.Fatalf("no navigate event through the proxy: %q", got)
		}
	}
}
