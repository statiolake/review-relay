package server

// The cases of DevHub's レビュー tab (main/review/reviewHost.test.ts and
// model/review.test.ts there), ported as cases on a real repository: what
// the tab asked git for, the core answers now.

import (
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/statiolake/review-relay/internal/review"
	"github.com/statiolake/review-relay/internal/workspace"
)

type fixture struct {
	t     *testing.T
	repo  string
	data  string
	ts    *httptest.Server
	scope string // the query naming the diff
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func writeFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// newFixture: origin has a.txt and gone.txt; the clone's branch work
// changes a.txt, deletes gone.txt (committed) and adds new.txt (untracked).
func newFixture(t *testing.T) *fixture {
	t.Helper()
	scratch, _ := filepath.EvalSymlinks(t.TempDir())
	origin, repo := filepath.Join(scratch, "origin"), filepath.Join(scratch, "repo")
	os.Mkdir(origin, 0o755)
	runGit(t, origin, "init", "-q", "-b", "main")
	writeFile(t, origin, "a.txt", "one\ntwo\nthree\n")
	writeFile(t, origin, "gone.txt", "bye\n")
	runGit(t, origin, "add", ".")
	runGit(t, origin, "commit", "-qm", "first")
	runGit(t, scratch, "clone", "-q", origin, repo)
	runGit(t, repo, "checkout", "-qb", "work")
	writeFile(t, repo, "a.txt", "one\nTWO\nthree\nfour\n")
	runGit(t, repo, "rm", "-q", "gone.txt")
	runGit(t, repo, "commit", "-qam", "change")
	writeFile(t, repo, "new.txt", "fresh\n")
	f := &fixture{t: t, repo: repo, data: t.TempDir()}
	f.start()
	f.use(`["--branch"]`)
	return f
}

// start serves the repository's review (again: a restart keeps the data).
func (f *fixture) start() {
	f.t.Helper()
	if f.ts != nil {
		f.ts.Close()
	}
	ws, err := workspace.Open(f.repo, nil)
	if err != nil {
		f.t.Fatal(err)
	}
	store, _ := review.Open(filepath.Join(f.data, "state.json"))
	prefs, _ := OpenPrefs(filepath.Join(f.data, "viewer.json"))
	s := New(ws, store, prefs, filepath.Join(f.data, "reviews"), "/bin/review-relay")
	f.ts = httptest.NewUnstartedServer(nil)
	f.ts.Start()
	s.SetAddr(f.ts.Listener.Addr().String())
	f.ts.Config.Handler = s.Handler()
	f.t.Cleanup(f.ts.Close)
}

func (f *fixture) use(scope string) { f.scope = "scope=" + url.QueryEscape(scope) }

func (f *fixture) call(method, path, body string, into any) int {
	f.t.Helper()
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	code, out := do(f.t, f.ts, method, path+sep+f.scope, body, nil)
	encoded, _ := json.Marshal(out)
	if into != nil {
		json.Unmarshal(encoded, into)
	}
	return code
}

type listed struct {
	Files []struct {
		Path, Status, OldPath, Hash, Viewed string
		Added, Deleted                      *int
		Untracked                           bool
	}
	Reviewed map[string]string
	Diff     *struct {
		Args []string
		Base *workspace.Base
	}
	Listing  string
	Sentence workspace.Sentence
	Error    string
}

func (f *fixture) files() listed {
	f.t.Helper()
	var l listed
	if code := f.call("GET", "/v1/files", "", &l); code != 200 {
		f.t.Fatalf("files: %d %s", code, l.Error)
	}
	return l
}

func (f *fixture) viewed() map[string]string {
	out := map[string]string{}
	for _, e := range f.files().Files {
		out[e.Path] = e.Viewed
	}
	return out
}

type viewed struct {
	Changed, SinceReview, Binary bool
	SinceLines                   []int
	Lines                        []workspace.Line
	Error                        string
}

func (f *fixture) view(path, query string) viewed {
	f.t.Helper()
	var v viewed
	if code := f.call("GET", "/v1/view?path="+url.QueryEscape(path)+query, "", &v); code != 200 {
		f.t.Fatalf("view %s: %d %s", path, code, v.Error)
	}
	return v
}

func rows(lines []workspace.Line) []string {
	var out []string
	for _, l := range lines {
		out = append(out, l.Kind+l.Text)
	}
	return out
}

func (f *fixture) hash(path string) string {
	return runGit(f.t, f.repo, "hash-object", path)
}

func TestTheBranchAgainstItsBase(t *testing.T) {
	f := newFixture(t)
	l := f.files()
	if l.Diff == nil || l.Diff.Base == nil || l.Diff.Base.Name != "origin/main" ||
		l.Diff.Base.Commit != runGit(t, f.repo, "merge-base", "HEAD", "origin/main") ||
		l.Diff.Base.By != workspace.ByNearest ||
		!slices.Equal(l.Diff.Args, []string{"--merge-base", "origin/main"}) {
		t.Fatalf("diff: %+v", l.Diff)
	}
	type file struct {
		path, status    string
		added, deleted  int
		untracked, hash bool
	}
	var got []file
	for _, e := range l.Files {
		got = append(got, file{e.Path, e.Status, *e.Added, *e.Deleted, e.Untracked, e.Hash != ""})
	}
	want := []file{{"a.txt", "M", 2, 1, false, true}, {"gone.txt", "D", 0, 1, false, true}, {"new.txt", "A", 1, 0, true, true}}
	if !slices.Equal(got, want) {
		t.Fatalf("files %+v", got)
	}
	if l.Files[0].Hash != f.hash("a.txt") || l.Files[1].Hash != workspace.DeletedID {
		t.Fatalf("hashes %+v", l.Files)
	}
	if v := f.view("a.txt", ""); !v.Changed || !slices.Equal(rows(v.Lines), []string{" one", "-two", "+TWO", " three", "+four"}) {
		t.Fatalf("a.txt %+v", v)
	}
	if v := f.view("new.txt", ""); !slices.Equal(v.Lines, []workspace.Line{{Kind: "+", New: 1, Text: "fresh"}}) {
		t.Fatalf("new.txt %+v", v.Lines)
	}
	if v := f.view("gone.txt", ""); !slices.Equal(v.Lines, []workspace.Line{{Kind: "-", Old: 1, Text: "bye"}}) {
		t.Fatalf("gone.txt %+v", v.Lines)
	}
}

func TestSaysWhyThereIsNoBase(t *testing.T) {
	f := newFixture(t)
	runGit(t, f.repo, "remote", "set-head", "origin", "--delete")
	runGit(t, f.repo, "update-ref", "-d", "refs/remotes/origin/main")
	runGit(t, f.repo, "branch", "-qD", "main")
	runGit(t, f.repo, "update-ref", "refs/heads/other", runGit(t, f.repo, "commit-tree", "-m", "other", "HEAD^{tree}"))
	var out listed
	if code := f.call("GET", "/v1/files", "", &out); code != 400 || !strings.Contains(out.Error, "base branch") || out.Sentence.Code != "noBase" {
		t.Fatalf("no base: %d %q", code, out.Error)
	}
	f.use(`["HEAD"]`)
	if l := f.files(); len(l.Files) != 1 || l.Files[0].Path != "new.txt" || l.Diff.Base.Name != "HEAD" {
		t.Fatalf("uncommitted: %+v", l)
	}
}

func TestTheBaseIsUpstreamsThenOriginsThenLocal(t *testing.T) {
	f := newFixture(t)
	runGit(t, f.repo, "update-ref", "refs/remotes/upstream/trunk", "HEAD~")
	runGit(t, f.repo, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk")
	if b := f.files().Diff.Base; b.Name != "upstream/trunk" {
		t.Fatalf("upstream first: %+v", b)
	}
	runGit(t, f.repo, "remote", "set-head", "origin", "--delete")
	runGit(t, f.repo, "update-ref", "-d", "refs/remotes/origin/main")
	runGit(t, f.repo, "symbolic-ref", "-d", "refs/remotes/upstream/HEAD")
	runGit(t, f.repo, "update-ref", "-d", "refs/remotes/upstream/trunk")
	if b := f.files().Diff.Base; b.Name != "main" {
		t.Fatalf("local main: %+v", b)
	}
}

func TestAnUnchangedFileIsDrawnAsItIsAndAPathOutsideIsRefused(t *testing.T) {
	f := newFixture(t)
	writeFile(t, f.repo, "same.txt", "x\n")
	writeFile(t, f.repo, "blob.bin", "a\x00b")
	runGit(t, f.repo, "add", "same.txt", "blob.bin")
	runGit(t, f.repo, "commit", "-qm", "same")
	f.use(`["HEAD"]`)
	if v := f.view("same.txt", ""); v.Changed || !slices.Equal(v.Lines, []workspace.Line{{Kind: " ", Old: 1, New: 1, Text: "x"}}) {
		t.Fatalf("same.txt %+v", v)
	}
	writeFile(t, f.repo, "blob.bin", "a\x00c")
	if v := f.view("blob.bin", ""); !v.Changed || !v.Binary || len(v.Lines) != 0 {
		t.Fatalf("binary %+v", v)
	}
	if l := f.files(); l.Files[0].Path != "blob.bin" || l.Files[0].Added != nil {
		t.Fatalf("a binary file has counts: %+v", l.Files[0])
	}
	var out viewed
	if code := f.call("GET", "/v1/view?path=../origin/a.txt", "", &out); code != 400 {
		t.Fatalf("outside: %d", code)
	}
}

func TestViewedMarksAndWhatChangedSince(t *testing.T) {
	f := newFixture(t)
	mark := `{"files":[{"path":"a.txt","hash":"` + f.hash("a.txt") + `"},{"path":"gone.txt","hash":"deleted"}]}`
	if code := f.call("PUT", "/v1/reviewed", mark, nil); code != 200 {
		t.Fatalf("mark: %d", code)
	}
	if v := f.viewed(); v["a.txt"] != "viewed" || v["gone.txt"] != "viewed" || v["new.txt"] != "" {
		t.Fatalf("viewed %v", v)
	}

	writeFile(t, f.repo, "a.txt", "one\nTWO\nthree\nfour\nfive\n")
	if v := f.viewed(); v["a.txt"] != "changed" {
		t.Fatalf("after a change %v", v)
	}
	since := f.view("a.txt", "")
	if !since.SinceReview || !slices.Equal(rows(since.Lines), []string{" one", " TWO", " three", " four", "+five"}) {
		t.Fatalf("since %+v", since)
	}
	if full := f.view("a.txt", "&full=1"); full.SinceReview || !slices.Equal(full.SinceLines, []int{5}) || len(full.Lines) != 6 {
		t.Fatalf("full %+v", full)
	}

	// The same content back: the mark is back, and kept across a restart.
	writeFile(t, f.repo, "a.txt", "one\nTWO\nthree\nfour\n")
	if v := f.viewed(); v["a.txt"] != "viewed" {
		t.Fatalf("content back %v", v)
	}
	f.start()
	if v := f.viewed(); v["a.txt"] != "viewed" || v["gone.txt"] != "viewed" {
		t.Fatalf("after a restart %v", v)
	}
	if v := f.view("a.txt", ""); v.SinceReview || v.SinceLines != nil {
		t.Fatalf("unchanged since: %+v", v)
	}

	// The content the reviewer saw, or nothing.
	stale := `{"path":"a.txt","hash":"` + strings.Repeat("0", 40) + `"}`
	if code := f.call("PUT", "/v1/reviewed", stale, nil); code != 409 {
		t.Fatalf("stale: %d", code)
	}
	var out struct{ Error string }
	if code := f.call("PUT", "/v1/reviewed", `{"path":"nope","hash":"x"}`, &out); code != 400 || !strings.Contains(out.Error, "not part of this diff") {
		t.Fatalf("not in the diff: %d %q", code, out.Error)
	}
	if code := f.call("PUT", "/v1/reviewed", `{"files":[{"path":"a.txt","hash":""}]}`, nil); code != 200 || f.viewed()["a.txt"] != "" {
		t.Fatalf("unmark: %d", code)
	}
}

func TestMarksAreKeptPerDiffAndForAFileThatLeavesIt(t *testing.T) {
	f := newFixture(t)
	f.call("PUT", "/v1/reviewed", `{"path":"new.txt","hash":"`+f.hash("new.txt")+`"}`, nil)
	f.call("PUT", "/v1/reviewed", `{"path":"a.txt","hash":"`+f.hash("a.txt")+`"}`, nil)
	f.use(`["HEAD"]`)
	if v := f.viewed(); len(v) != 1 || v["new.txt"] != "" {
		t.Fatalf("another diff's marks: %v", v)
	}
	f.use(`["--merge-base","origin/main"]`) // what --branch resolves to: the same diff
	if v := f.viewed(); v["a.txt"] != "viewed" {
		t.Fatalf("--branch and its base: %v", v)
	}
	f.use(`["--branch"]`)

	os.Remove(filepath.Join(f.repo, "new.txt"))
	if l := f.files(); len(l.Files) != 2 || l.Reviewed["new.txt"] == "" {
		t.Fatalf("a file that left the diff: %+v", l)
	}
	writeFile(t, f.repo, "new.txt", "fresh\n")
	if v := f.viewed(); v["new.txt"] != "viewed" {
		t.Fatalf("back: %v", v)
	}

	if code := f.call("DELETE", "/v1/reviewed", "", nil); code != 200 {
		t.Fatal(code)
	}
	if v := f.viewed(); v["a.txt"] != "" || v["new.txt"] != "" {
		t.Fatalf("cleared: %v", v)
	}
}

func TestScopesAreOnlyTheWorkTreesDiffs(t *testing.T) {
	f := newFixture(t)
	f.use(`["--merge-base","origin/main"]`)
	if l := f.files(); len(l.Files) != 3 || l.Diff.Base.Name != "origin/main" {
		t.Fatalf("X...: %+v", l)
	}
	left := runGit(t, f.repo, "rev-parse", "origin/main")
	// origin's main goes on: what it got since is not this branch's undoing.
	runGit(t, f.repo, "update-ref", "refs/remotes/origin/main", runGit(t, f.repo, "commit-tree", "-p", "origin/main", "-m", "on", "origin/main^{tree}"))
	f.use(`["origin/main"]`)
	if l := f.files(); l.Diff.Base.Commit != left || !slices.Equal(l.Diff.Args, []string{"--merge-base", "origin/main"}) {
		t.Fatalf("a branch: %+v", l.Diff)
	}
	f.use(`["` + left + `"]`)
	if l := f.files(); !slices.Equal(l.Diff.Args, []string{left}) || l.Diff.Base.Commit != left {
		t.Fatalf("a commit: %+v", l.Diff)
	}
	for scope, want := range map[string]string{
		`["a..b"]`:                 "range",
		`["origin/main...HEAD"]`:   "range",
		`["--cached"]`:             "not a revision",
		`["--merge-base","-x"]`:    "not a revision",
		`["main","--","a.txt"]`:    "not a scope",
		`[""]`:                     "name a revision",
		`[]`:                       "name a scope",
		`"--branch"`:               "JSON array",
		`["no-such-revision"]`:     `there is no branch, tag or commit "no-such-revision"`,
		`["--branch","--cached"]`:  "not a scope",
		`["--merge-base","a b"]`:   "not a revision",
		`["--merge-base","a..b"]`:  "range",
		`["--merge-base"]`:         "not a revision",
		`["HEAD~","HEAD"]`:         "not a scope",
		`["--no-index","a","b"]`:   "not a scope",
		`["--merge-base","x","y"]`: "not a scope",
	} {
		f.use(scope)
		var out struct{ Error string }
		if code := f.call("GET", "/v1/files", "", &out); code != 400 || !strings.Contains(out.Error, want) {
			t.Errorf("%s: %d %q, want %q", scope, code, out.Error, want)
		}
	}
}

func TestMarksAreImportedFromGitBlobs(t *testing.T) {
	f := newFixture(t)
	// DevHub kept a snapshot as a blob (git hash-object -w) under a ref of
	// its own; RV4 hands it over, then deletes the ref.
	cmd := exec.Command("git", "-C", f.repo, "hash-object", "-w", "--stdin")
	cmd.Stdin = strings.NewReader("one\nTWO\nthree\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	blob := strings.TrimSpace(string(out))
	body := `{"marks":{"a.txt":"` + blob + `","gone.txt":"-","new.txt":"` + strings.Repeat("ab", 20) + `"}}`
	var res struct {
		Imported int
		Skipped  []struct{ Path, Error string }
	}
	if code := f.call("POST", "/v1/reviewed/import", body, &res); code != 200 || res.Imported != 2 ||
		len(res.Skipped) != 1 || res.Skipped[0].Path != "new.txt" {
		t.Fatalf("import: %d %+v", code, res)
	}
	os.Remove(filepath.Join(f.repo, ".git", "objects", blob[:2], blob[2:])) // the blob is gone
	if v := f.viewed(); v["a.txt"] != "changed" || v["gone.txt"] != "viewed" || v["new.txt"] != "" {
		t.Fatalf("imported marks %v", v)
	}
	if v := f.view("a.txt", ""); !slices.Equal(rows(v.Lines), []string{" one", " TWO", " three", "+four"}) {
		t.Fatalf("since the imported snapshot: %+v", v)
	}
	if code := f.call("POST", "/v1/reviewed/import", `{"marks":{"a.txt":"HEAD"}}`, nil); code != 400 {
		t.Fatalf("not an id: %d", code)
	}
}

func TestAFileOfAListingIsDrawnAndMarkedAsListedWhileItIsAsItWas(t *testing.T) {
	f := newFixture(t)
	listing := "&listing=" + f.files().Listing
	mark := func(hash string) int {
		return f.call("PUT", "/v1/reviewed?"+listing[1:], `{"path":"a.txt","hash":"`+hash+`"}`, nil)
	}
	for _, path := range []string{"a.txt", "gone.txt", "new.txt"} {
		if a, b := f.view(path, listing), f.view(path, ""); !a.Changed || !slices.Equal(a.Lines, b.Lines) {
			t.Errorf("%s: %+v, want %+v", path, a, b)
		}
	}
	seen := f.hash("a.txt")
	if code := mark(seen); code != 200 || f.viewed()["a.txt"] != "viewed" {
		t.Fatalf("mark: %d %v", code, f.viewed())
	}
	if f.files().Listing != listing[len("&listing="):] {
		t.Error("the same diff is another listing")
	}
	writeFile(t, f.repo, "a.txt", "one\nTWO\nthree\nfour\nfive\n")
	if v := f.view("a.txt", listing); !v.SinceReview || !slices.Equal(rows(v.Lines), []string{" one", " TWO", " three", " four", "+five"}) {
		t.Errorf("changed since: %+v", v)
	}
	if code := mark(seen); code != 409 {
		t.Errorf("marked as it no longer is: %d", code)
	}
}

func TestTheBaseIsChosen(t *testing.T) {
	f := newFixture(t)
	runGit(t, f.repo, "branch", "older", "HEAD~")
	if code := f.call("PUT", "/v1/base", `{"base":"older"}`, nil); code != 200 {
		t.Fatalf("choose: %d", code)
	}
	if b := f.files().Diff.Base; b.Name != "older" || b.By != workspace.ByChoice {
		t.Fatalf("chosen: %+v", b)
	}
	var out listed
	if code := f.call("PUT", "/v1/base", `{"base":"nowhere"}`, &out); code != 400 || out.Sentence.Code != "noRevision" {
		t.Fatalf("nowhere: %d %+v", code, out)
	}
}
