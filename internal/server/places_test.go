package server

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

type thread struct {
	ID       string
	Line     int
	EndLine  int
	Text     []string
	Outdated bool
	Anchor   any
}

func TestAThreadFollowsItsLines(t *testing.T) {
	ts, root := newTestServer(t)
	threads := func() []thread {
		t.Helper()
		var out struct{ Comments []thread }
		_, answer := do(t, ts, "GET", "/v1/comments", "", nil)
		encoded, _ := json.Marshal(answer)
		json.Unmarshal(encoded, &out)
		return out.Comments
	}
	want := func(when string, line int, outdated bool) {
		t.Helper()
		for i, c := range threads() {
			if c.Line != line || c.EndLine != line || c.Outdated != (outdated && i == 0) || c.Anchor != nil {
				t.Fatalf("%s: %+v, want line %d, outdated %v", when, c, line, outdated)
			}
		}
	}
	id := threads
	if code, out := do(t, ts, "POST", "/v1/comments", `{"path":"a.txt","line":1,"body":"why two"}`, nil); code != 201 {
		t.Fatalf("add: %v", out)
	}
	one := id()[0]
	if len(one.Text) != 1 || one.Text[0] != "two" {
		t.Fatalf("text: %+v", one)
	}
	writeFile(t, root, "a.txt", "zero\none\ntwo\nthree\n")
	want("a line above", 2, false)
	reply := func(line int) {
		t.Helper()
		if code, out := do(t, ts, "POST", "/v1/comments/"+one.ID+"/replies", fmt.Sprintf(`{"path":"a.txt","line":%d,"body":"so"}`, line), nil); code != 201 {
			t.Fatalf("reply: %v", out)
		}
	}
	reply(2)
	want("a reply where it is", 2, false)
	writeFile(t, root, "a.txt", "zero\none\n2\nthree\n")
	want("its line changed", 2, true)
	reply(2)
	want("a reply where it was", 2, true)

	move := func(line int) {
		t.Helper()
		if code, out := do(t, ts, "PUT", "/v1/comments/"+one.ID+"/location", fmt.Sprintf(`{"path":"a.txt","line":%d}`, line), nil); code != 200 {
			t.Fatalf("move: %v", out)
		}
	}
	move(3)
	want("moved, gone all the same", 3, true)
	writeFile(t, root, "a.txt", "zero\none\ntwo\nthree\n")
	want("its line back", 2, false)
	move(7) // lines added in an editor, not saved
	want("an editor's buffer", 7, false)
	writeFile(t, root, "a.txt", "1\n2\n3\n4\n5\nzero\none\ntwo\nthree\n")
	want("saved", 7, false)
	reply(8)
	if c := threads()[0]; c.Line != 8 || c.Text[0] != "three" {
		t.Fatalf("a reply elsewhere: %+v", c)
	}
	os.Remove(filepath.Join(root, "a.txt"))
	want("the file deleted", 8, true)
}

func TestAThreadOnABufferNotSaved(t *testing.T) {
	ts, root := newTestServer(t)
	if code, out := do(t, ts, "POST", "/v1/comments", `{"path":"a.txt","line":4,"text":["new"],"body":"b"}`, nil); code != 201 {
		t.Fatalf("add: %v", out)
	}
	at := func() string {
		_, out := do(t, ts, "GET", "/v1/comments", "", nil)
		c := out["comments"].([]any)[0].(map[string]any)
		return fmt.Sprint(c["line"], c["outdated"])
	}
	if at() != "4 <nil>" {
		t.Fatal(at())
	}
	writeFile(t, root, "a.txt", "one\ntwo\nthree\nfour\nfive\nnew\n")
	if at() != "5 <nil>" {
		t.Fatal(at())
	}
	if code, _ := do(t, ts, "POST", "/v1/comments", `{"path":"a.txt","line":0,"text":["a","b"],"body":"b"}`, nil); code != 400 {
		t.Fatalf("text of another length: %d", code)
	}
}

func TestLocateFindsAFrontEndsOwnComments(t *testing.T) {
	f := newFixture(t)
	const comments = `{"comments":[
		{"id":"n","path":"a.txt","side":"new","start":2,"end":3,"quote":"-two\n+TWO\n three"},
		{"id":"o","path":"a.txt","side":"old","start":2,"end":2,"quote":"-two"},
		{"id":"g","path":"gone.txt","side":"old","start":1,"end":1,"quote":"-bye"},
		{"id":"u","path":"new.txt","side":"new","start":1,"end":1,"quote":"+fresh"},
		{"id":"x","path":"nowhere.txt","side":"new","start":1,"end":1,"quote":"+x"}]}`
	locate := func(query string) string {
		t.Helper()
		var out struct {
			Comments []struct {
				ID         string
				Start, End int
				Outdated   bool
			}
			Error string
		}
		if code := f.call("POST", "/v1/locate"+query, comments, &out); code != 200 {
			t.Fatalf("locate: %d %s", code, out.Error)
		}
		said := ""
		for _, c := range out.Comments {
			said += fmt.Sprintf("%s%d-%d", c.ID, c.Start, c.End)
			if c.Outdated {
				said += "!"
			}
			said += " "
		}
		return said
	}
	listing := f.files().Listing
	for _, query := range []string{"", "?listing=" + listing} {
		if got := locate(query); got != "n2-3 o2-2 g1-1 u1-1 x1-1! " {
			t.Fatalf("%q: %s", query, got)
		}
	}
	writeFile(t, f.repo, "a.txt", "zero\none\nTWO\nthree\nfour\n")
	writeFile(t, f.repo, "new.txt", "other\n")
	if got := locate("?listing=" + listing); got != "n3-4 o2-2 g1-1 u1-1! x1-1! " {
		t.Fatalf("after an edit: %s", got)
	}
	if code := f.call("POST", "/v1/locate", `{"comments":[{"id":"n","path":"a.txt","side":"left"}]}`, nil); code != 400 {
		t.Fatalf("no such side: %d", code)
	}
}

func TestADetachedHeadsBaseIsChosenToo(t *testing.T) {
	f := newFixture(t)
	runGit(t, f.repo, "checkout", "-q", "--detach")
	if code := f.call("PUT", "/v1/base", `{"base":"HEAD~1"}`, nil); code != 200 {
		t.Fatalf("choose: %d", code)
	}
	if b := f.files().Diff.Base; b.Name != "HEAD~1" || b.By != "choice" {
		t.Fatalf("chosen: %+v", b)
	}
	if code := f.call("PUT", "/v1/base", `{"base":""}`, nil); code != 200 {
		t.Fatalf("take back: %d", code)
	}
	if b := f.files().Diff.Base; b.By == "choice" {
		t.Fatalf("taken back: %+v", b)
	}
	f.call("PUT", "/v1/base", `{"base":"HEAD~1"}`, nil)
	runGit(t, f.repo, "checkout", "-q", "work")
	if b := f.files().Diff.Base; b.By == "choice" {
		t.Fatalf("on a branch: %+v", b)
	}
}
