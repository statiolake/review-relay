package workspace

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// baseRepo is a clone whose origin has develop (the default branch),
// release (cut from it) and feature (cut from it), each with commits of its
// own, on develop.
func baseRepo(t *testing.T) string {
	t.Helper()
	// The person's gh is not asked, nor their configuration read.
	gh(t, `echo 'no pull requests found for branch "x"' >&2; exit 1`)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	scratch, _ := filepath.EvalSymlinks(t.TempDir())
	origin, dir := filepath.Join(scratch, "origin"), filepath.Join(scratch, "repo")
	os.Mkdir(origin, 0o755)
	git(t, origin, "init", "-q", "-b", "develop")
	commit(t, origin, "one")
	git(t, origin, "branch", "release")
	git(t, origin, "branch", "feature")
	commit(t, origin, "two")
	for _, b := range []string{"release", "feature"} {
		git(t, origin, "switch", "-q", b)
		commit(t, origin, b+"1")
	}
	git(t, origin, "switch", "-q", "develop")
	git(t, scratch, "clone", "-q", origin, dir)
	return dir
}

// gh puts a gh that runs script first on PATH.
func gh(t *testing.T, script string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "gh"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// onGitHub has dir's origin be acme/app on GitHub, still fetched from where it is.
func onGitHub(t *testing.T, dir string) {
	t.Helper()
	const url = "git@github.com:acme/app.git"
	git(t, dir, "config", "url."+filepath.Join(filepath.Dir(dir), "origin")+".insteadOf", url)
	git(t, dir, "config", "remote.origin.url", url)
}

func commit(t *testing.T, dir, name string) {
	t.Helper()
	write(t, dir, name+".txt", name+"\n")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-q", "-m", name)
}

func baseOf(t *testing.T, dir string) Base {
	t.Helper()
	w, err := Open(dir, []string{BranchFlag})
	if err != nil {
		t.Fatal(err)
	}
	b, err := w.Base()
	if err != nil {
		t.Fatal(err)
	}
	return *b
}

func wantBase(t *testing.T, dir, name, by string) {
	t.Helper()
	if b := baseOf(t, dir); b.Name != name || b.By != by {
		t.Errorf("%s (%s), want %s (%s)", b.Name, b.By, name, by)
	}
}

func TestTheNearestBranchIsTheBase(t *testing.T) {
	for _, c := range []struct {
		name string
		make [][]string // git commands; "commit X" commits
		want string
	}{
		{"cut from the default branch", [][]string{{"switch", "-qc", "x"}, {"commit", "x1"}}, "origin/develop"},
		{"stacked on a branch that went on", [][]string{
			{"switch", "-q", "feature"}, {"switch", "-qc", "x"}, {"commit", "x1"},
			{"switch", "-q", "feature"}, {"commit", "feature2"}, {"switch", "-q", "x"}}, "feature"},
		{"cut from a remote's branch, which is its upstream", [][]string{
			{"switch", "-qc", "x", "origin/release"}, {"commit", "x1"}}, "origin/release"},
		{"rebased off its parent", [][]string{
			{"switch", "-qc", "x", "origin/feature"}, {"commit", "x1"},
			{"rebase", "-q", "--onto", "origin/develop", "HEAD~1"}}, "origin/develop"},
		{"no commit yet", [][]string{{"switch", "-qc", "x", "origin/release"}}, "origin/release"},
		{"no commit yet, its parent gone on", [][]string{
			{"switch", "-q", "release"}, {"switch", "-qc", "x"}, {"switch", "-q", "release"},
			{"commit", "release2"}, {"switch", "-q", "x"}}, "release"},
		{"pushed, the pushed one behind", [][]string{
			{"switch", "-qc", "x", "--no-track", "origin/release"}, {"commit", "x1"},
			{"push", "-q", "origin", "x"}, {"commit", "x2"}}, "origin/release"},
		{"pushed under the person's name", [][]string{
			{"switch", "-qc", "x", "--no-track", "origin/release"}, {"commit", "x1"},
			{"push", "-q", "-u", "origin", "x:user/x"}, {"commit", "x2"}}, "origin/release"},
		{"a branch cut from it later", [][]string{
			{"switch", "-qc", "x", "origin/release"}, {"commit", "x1"},
			{"switch", "-qc", "a-child"}, {"commit", "child1"}, {"switch", "-q", "x"}}, "origin/release"},
		{"siblings cut from the default branch too", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"},
			{"switch", "-qc", "a-sibling", "origin/develop"}, {"commit", "sibling1"}, {"switch", "-q", "x"}}, "origin/develop"},
		{"siblings, as the reflog says where it was made", [][]string{
			{"switch", "-qc", "x", "--no-track", "origin/release"}, {"commit", "x1"},
			{"switch", "-qc", "a-sibling", "--no-track", "origin/release"}, {"commit", "sibling1"}, {"switch", "-q", "x"}}, "origin/release"},
		{"siblings, no reflog, its parent merged in since", [][]string{
			{"switch", "-q", "release"}, {"switch", "-qc", "x"}, {"commit", "x1"},
			{"switch", "-q", "release"}, {"commit", "release2"}, {"switch", "-qc", "a-sibling"}, {"commit", "sibling1"},
			{"switch", "-q", "release"}, {"commit", "release3"},
			{"switch", "-q", "x"}, {"merge", "-q", "-m", "merged", "release"}, {"commit", "x2"},
			{"reflog", "expire", "--expire=all", "--all"}}, "release"},
		{"detached", [][]string{
			{"switch", "-qc", "x", "origin/release"}, {"commit", "x1"}, {"switch", "-q", "--detach"}}, "origin/release"},
		// What this branch made is its own, whoever else has it since.
		{"a backup of it, made before it went on", [][]string{
			{"switch", "-qc", "x", "origin/release"}, {"commit", "x1"}, {"branch", "x-backup"}, {"commit", "x2"}}, "origin/release"},
		{"merged into another branch, before it went on", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"switch", "-qc", "integration", "origin/develop"},
			{"merge", "-q", "--no-ff", "-m", "x merged", "x"}, {"switch", "-q", "x"}, {"commit", "x2"},
			{"reflog", "expire", "--expire=all", "--all"}}, "origin/develop"},
		{"renamed since", [][]string{
			{"switch", "-q", "release"}, {"switch", "-qc", "x"}, {"commit", "x1"}, {"branch", "-m", "y"},
			{"branch", "keep"}, {"commit", "x2"}}, "release"},
		{"a commit made on the default branch by mistake", [][]string{
			{"commit", "x1"}, {"switch", "-qc", "x"}, {"branch", "-qf", "develop", "origin/develop"}, {"commit", "x2"}}, "origin/develop"},
		{"its parent merged into the default branch, which was merged in", [][]string{
			{"switch", "-q", "feature"}, {"switch", "-qc", "x"}, {"commit", "x1"}, {"switch", "-q", "develop"},
			{"merge", "-q", "-m", "feature merged", "feature"}, {"update-ref", "refs/remotes/origin/develop", "develop"},
			{"switch", "-q", "x"}, {"merge", "-q", "-m", "develop merged", "develop"}, {"commit", "x2"}}, "origin/develop"},
		{"detached where a branch is", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"commit", "x2"}, {"switch", "-q", "--detach"}}, "origin/develop"},
		{"a tag of the base's name", [][]string{
			{"switch", "-q", "release"}, {"switch", "-qc", "x"}, {"commit", "x1"}, {"tag", "release"},
			{"update-ref", "-d", "refs/remotes/origin/release"}}, "heads/release"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := baseRepo(t)
			for _, args := range c.make {
				if args[0] == "commit" {
					commit(t, dir, args[1])
				} else {
					git(t, dir, args...)
				}
			}
			wantBase(t, dir, c.want, ByNearest)
		})
	}
}

func TestTheDefaultBranchIsComparedWithWhereItWasPushed(t *testing.T) {
	dir := baseRepo(t)
	commit(t, dir, "ahead")
	wantBase(t, dir, "origin/develop", ByDefault)

	alone := repo(t) // main alone, no remote: what is not committed
	wantBase(t, alone, "main", ByDefault)
	git(t, alone, "branch", "-m", "main", "topic") // its only branch
	wantBase(t, alone, "topic", ByDefault)
	git(t, alone, "switch", "-q", "--orphan", "other")
	commit(t, alone, "other")
	if _, err := Open(alone, []string{BranchFlag}); err == nil || !strings.Contains(err.Error(), "could not find a base branch") {
		t.Fatalf("no base accepted: %v", err)
	}
}

func TestTheBaseIsFoundAnewWhenABranchMoves(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "origin/feature")
	commit(t, dir, "x1")
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"origin/feature", "origin/develop"} {
		d, err := w.WithDiff([]string{BranchFlag})
		if err != nil || !slices.Equal(d.DiffArgs, []string{"--merge-base", want}) {
			t.Fatalf("%v %v, want %s", d, err, want)
		}
		git(t, dir, "rebase", "-q", "--onto", "origin/develop", "HEAD~1")
	}
}

func TestAPullRequestsBaseIsTheBase(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "--no-track", "origin/feature")
	commit(t, dir, "x1")
	git(t, dir, "push", "-q", "origin", "x")
	onGitHub(t, dir)
	view := func(base, state, repository string) string {
		return `echo '{"number":7,"baseRefName":"` + base + `","state":"` + state + `","url":"https://github.com/` + repository + `/pull/7"}'`
	}
	gh(t, view("release", "OPEN", "Acme/App"))
	if b := baseOf(t, dir); b.Name != "origin/release" || b.By != ByPullRequest || b.PullRequest != 7 || b.Doubt != nil {
		t.Fatalf("open: %+v", b)
	}
	for script, doubt := range map[string]string{
		view("release", "MERGED", "acme/app"):                      "",
		`echo 'no pull requests found for branch "x"' >&2; exit 1`: "",
		view("gone", "OPEN", "acme/app"):                           "git fetch origin gone",
		view("release", "OPEN", "else/app"):                        "no remote of this clone",
		`echo 'error connecting to api.github.com' >&2; exit 1`:    "error connecting",
		`echo 'not json'`:                                          "not JSON",
	} {
		gh(t, script)
		if b := baseOf(t, dir); b.Name != "origin/feature" || b.By != ByNearest || (doubt == "") != (b.Doubt == nil) || b.Doubt != nil && !strings.Contains(b.Doubt.Text, doubt) {
			t.Errorf("%s: %+v, want doubt %q", script, b, doubt)
		}
	}

	// gh pr checkout of a fork's: no remote's branch stands for it.
	gh(t, view("release", "OPEN", "acme/app"))
	git(t, dir, "switch", "-qc", "theirs")
	wantBase(t, dir, "x", ByNearest) // nowhere but here: not asked for
	git(t, dir, "config", "branch.theirs.remote", "origin")
	git(t, dir, "config", "branch.theirs.merge", "refs/pull/7/head")
	wantBase(t, dir, "origin/release", ByPullRequest)
	// The default branch's own (a release of develop into another).
	git(t, dir, "switch", "-q", "develop")
	wantBase(t, dir, "origin/release", ByPullRequest)
	git(t, dir, "switch", "-q", "x")

	// What GitHub said is held, and asked again when the review is read again.
	gh(t, view("release", "OPEN", "acme/app"))
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	named := func() string {
		d, err := w.WithDiff([]string{BranchFlag})
		if err != nil {
			t.Fatal(err)
		}
		return d.DiffArgs[1]
	}
	if got := named(); got != "origin/release" {
		t.Fatal(got)
	}
	gh(t, view("develop", "OPEN", "acme/app"))
	if got := named(); got != "origin/release" {
		t.Fatalf("asked again at once: %s", got)
	}
	w.ForgetBase()
	if got := named(); got != "origin/develop" {
		t.Fatalf("not asked again: %s", got)
	}
}

// The base is fetched when GitHub's is not this clone's, and only then.
func TestAPullRequestsBaseIsFetched(t *testing.T) {
	dir := baseRepo(t)
	origin := filepath.Join(filepath.Dir(dir), "origin")
	git(t, dir, "switch", "-qc", "x", "--no-track", "origin/feature")
	commit(t, dir, "x1")
	git(t, dir, "push", "-q", "origin", "x")
	onGitHub(t, dir)
	rev := func(in, name string) string {
		out, err := exec.Command("git", "-C", in, "rev-parse", name).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	tip := func(sha string) {
		gh(t, `if [ "$1" = api ]; then echo '`+sha+`'; else echo '{"number":7,"baseRefName":"feature","state":"OPEN","url":"https://github.com/acme/app/pull/7"}'; fi`)
	}

	// Not here at all.
	left := rev(origin, "feature")
	git(t, dir, "update-ref", "-d", "refs/remotes/origin/feature")
	tip(left)
	if b := baseOf(t, dir); b.Name != "origin/feature" || b.By != ByPullRequest || b.Commit != left || b.Doubt != nil {
		t.Fatalf("missing: %+v", b)
	}

	// An old one, whose newer commits this branch has merged.
	git(t, origin, "switch", "-q", "feature")
	commit(t, origin, "feature2")
	moved := rev(origin, "feature")
	git(t, dir, "pull", "-q", "--no-rebase", "--no-edit", origin, "feature")
	if rev(dir, "origin/feature") != left {
		t.Fatal("origin/feature is not old")
	}
	develop := rev(dir, "origin/develop")
	git(t, origin, "switch", "-q", "develop")
	commit(t, origin, "three")
	tip(moved)
	if b := baseOf(t, dir); b.Commit != moved || b.Doubt != nil {
		t.Fatalf("old: %+v, want %s", b, moved)
	}
	if rev(dir, "origin/develop") != develop {
		t.Error("another branch was moved")
	}

	// As GitHub has it: the remote, which is gone, is not asked.
	git(t, dir, "config", "remote.origin.url", "https://github.invalid/acme/app")
	if b := baseOf(t, dir); b.Commit != moved || b.Doubt != nil {
		t.Fatalf("up to date: %+v", b)
	}
	// What cannot be fetched is compared with as it is, and said.
	tip(strings.Repeat("0", 40))
	if b := baseOf(t, dir); b.By != ByPullRequest || b.Commit != moved || b.Doubt == nil || b.Doubt.Code != "prFetchFailed" {
		t.Fatalf("unreachable: %+v", b)
	}
}

func TestAScopesRevision(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "origin/feature")
	commit(t, dir, "x1")
	git(t, dir, "tag", "v1", "origin/release")
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ scope, want []string }{
		{[]string{"HEAD"}, []string{"HEAD"}},
		{[]string{"HEAD~1"}, []string{"HEAD~1"}},
		{[]string{"v1"}, []string{"v1"}},
		{[]string{"develop"}, []string{"--merge-base", "develop"}},
		{[]string{"origin/release"}, []string{"--merge-base", "origin/release"}},
		{[]string{"release"}, []string{"--merge-base", "origin/release"}}, // only the remote has it
		{[]string{"--merge-base", "release"}, []string{"--merge-base", "origin/release"}},
		{[]string{"--merge-base", "v1"}, []string{"--merge-base", "v1"}},
	} {
		d, err := w.WithScope(c.scope)
		if err != nil || !slices.Equal(d.DiffArgs, c.want) {
			t.Errorf("%v: %v %v, want %v", c.scope, d, err, c.want)
			continue
		}
		if b, err := d.Base(); err != nil || b.By != ByName {
			t.Errorf("%v: %+v %v", c.scope, b, err)
		}
	}
	if _, err := w.WithScope([]string{"nowhere"}); err == nil || !strings.Contains(err.Error(), `there is no branch, tag or commit "nowhere"`) {
		t.Errorf("nowhere: %v", err)
	}
}

func TestAParentRewrittenSinceIsLeftWhereItWas(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "origin/feature")
	was := strings.TrimSpace(gitOut(t, dir, "rev-parse", "origin/feature"))
	commit(t, dir, "x1")
	git(t, dir, "switch", "-q", "feature")
	git(t, dir, "rebase", "-q", "origin/develop")
	git(t, dir, "push", "-qf", "origin", "feature")
	git(t, dir, "switch", "-q", "x")
	w, err := Open(dir, []string{BranchFlag})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := w.Base()
	if b.Name != "origin/feature" || b.Commit != was || !b.Rewritten {
		t.Fatalf("%+v, want origin/feature at %s", b, was)
	}
	if files, err := w.Files(); err != nil || len(files) != 1 || files[0].Path != "x1.txt" {
		t.Fatalf("%+v %v", files, err)
	}
	if w.Key() != DiffKey(w.Root, []string{"--merge-base", "origin/feature"}) {
		t.Fatalf("its marks are kept under %q", w.Key())
	}
}

func TestTheBaseChosenIsKeptForItsBranch(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "origin/release")
	commit(t, dir, "x1")
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if b := baseOf(t, dir); len(b.Others) == 0 || b.Others[0].Name != "origin/develop" || b.Others[0].By != ByDefault || b.Others[0].Commits != 2 {
		t.Fatalf("others: %+v", b.Others)
	}
	if err := w.ChooseBase("develop"); err != nil {
		t.Fatal(err)
	}
	b := baseOf(t, dir)
	if b.Name != "develop" || b.By != ByChoice || len(b.Others) == 0 || b.Others[0].Name != "origin/release" || !b.Others[0].Automatic {
		t.Fatalf("chosen: %+v", b)
	}
	git(t, dir, "switch", "-qc", "y", "origin/feature")
	wantBase(t, dir, "origin/feature", ByNearest)
	git(t, dir, "switch", "-q", "x")
	git(t, dir, "branch", "-m", "z")
	wantBase(t, dir, "develop", ByChoice)
	if err := w.ChooseBase("nowhere"); err == nil || !strings.Contains(err.Error(), "nowhere") {
		t.Fatalf("nowhere: %v", err)
	}
	git(t, dir, "branch", "-qD", "develop")
	git(t, dir, "update-ref", "-d", "refs/remotes/origin/develop")
	if b := baseOf(t, dir); b.By == ByChoice || b.Doubt == nil || b.Doubt.Code != "choiceGone" {
		t.Fatalf("gone: %+v", b)
	}
	if err := w.ChooseBase(""); err != nil {
		t.Fatal(err)
	}
	if b := baseOf(t, dir); b.Name != "origin/release" || b.Doubt != nil {
		t.Fatalf("found again: %+v", b)
	}
}

func TestGitHubIsNotWaitedFor(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "switch", "-qc", "x", "--no-track", "origin/feature")
	commit(t, dir, "x1")
	git(t, dir, "push", "-q", "origin", "x")
	onGitHub(t, dir)
	gate := filepath.Join(t.TempDir(), "gate")
	gh(t, `while [ ! -e '`+gate+`' ]; do sleep 0.05; done
echo '{"number":7,"baseRefName":"release","state":"OPEN","url":"https://github.com/acme/app/pull/7"}'`)
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	told := make(chan struct{}, 8)
	w.AskInBackground(func() { told <- struct{}{} })
	base := func() *Base {
		d, err := w.WithDiff([]string{BranchFlag})
		if err != nil {
			t.Fatal(err)
		}
		b, _ := d.Base()
		return b
	}
	for range 2 {
		if b := base(); b.Name != "origin/feature" || !b.Asking {
			t.Fatalf("before it answers: %+v", b)
		}
	}
	os.WriteFile(gate, nil, 0o644)
	<-told
	if b := base(); b.Name != "origin/release" || b.By != ByPullRequest || b.Asking {
		t.Fatalf("after: %+v", b)
	}
}

// Nothing says where the branch was made: what history alone tells is a
// guess when it has other candidates.
func TestAGuessSaysSo(t *testing.T) {
	for _, c := range []struct {
		name   string
		make   [][]string
		want   string // the base
		guess  bool
		others []string
	}{
		{"a clone's, with nothing else on its line", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"reflog", "expire", "--expire=all", "--all"}}, "origin/develop", false, nil},
		{"a backup reads as its parent", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"branch", "oldest"}, {"commit", "x2"}, {"branch", "newer"}, {"commit", "x3"},
			{"reflog", "expire", "--expire=all", "--all"}}, "newer", true, []string{"oldest", "origin/develop"}},
		{"one that has all of it: cut from it later, or its parent", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"switch", "-qc", "child"}, {"commit", "child1"}, {"switch", "-q", "x"},
			{"reflog", "expire", "--expire=all", "--all"}}, "origin/develop", true, []string{"child"}},
		{"recorded in the configuration", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"branch", "parent"}, {"commit", "x2"}, {"config", "branch.x.gh-merge-base", "parent"},
			{"reflog", "expire", "--expire=all", "--all"}}, "parent", false, []string{"origin/develop"}},
		{"its reflog says", [][]string{
			{"switch", "-q", "feature"}, {"switch", "-qc", "x"}, {"commit", "x1"}, {"branch", "x-backup"}, {"commit", "x2"}}, "feature", false, []string{"origin/develop"}},
		{"fetched, and switched to", [][]string{
			{"switch", "-qc", "y", "--no-track", "origin/develop"}, {"commit", "y1"}, {"push", "-q", "origin", "y"}, {"commit", "y2"}, {"push", "-q", "origin", "y:x"},
			{"switch", "-q", "develop"}, {"branch", "-qD", "y"}, {"switch", "-q", "x"}}, "origin/y", true, []string{"origin/develop"}},
		{"on no branch", [][]string{
			{"switch", "-qc", "x"}, {"commit", "x1"}, {"commit", "x2"}, {"switch", "-q", "--detach"}}, "origin/develop", true, []string{"x"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := baseRepo(t)
			for _, args := range c.make {
				if args[0] == "commit" {
					commit(t, dir, args[1])
				} else {
					git(t, dir, args...)
				}
			}
			b := baseOf(t, dir)
			var others []string
			for _, one := range b.Others {
				others = append(others, one.Name)
			}
			if b.Name != c.want || b.Guess != c.guess || !slices.Equal(others, c.others) {
				t.Errorf("%s, guess %v, others %q; want %s, %v, %q", b.Name, b.Guess, others, c.want, c.guess, c.others)
			}
			if c.guess != strings.Contains(b.How(), "it may be "+strings.Join(c.others, " or ")) {
				t.Errorf("how: %s", b.How())
			}
		})
	}
}

func TestRevisionsToChooseAmong(t *testing.T) {
	dir := baseRepo(t)
	git(t, dir, "tag", "-a", "v1", "-m", "a release", "origin/feature")
	w, err := Open(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	names := func(q string) (list []string) {
		t.Helper()
		found, err := w.Revisions(q)
		if err != nil {
			t.Fatal(err)
		}
		for _, one := range found {
			if len(one.Commit) < 40 || one.Subject == "" {
				t.Errorf("%+v", one)
			}
			list = append(list, one.Kind+" "+one.Name)
		}
		slices.Sort(list)
		return list
	}
	for q, want := range map[string][]string{
		"":        {"branch develop", "remote origin/develop", "remote origin/feature", "remote origin/release", "tag v1"},
		"FEAT":    {"remote origin/feature"},
		"develop": {"branch develop", "remote origin/develop"},
		"HEAD~1":  {"commit HEAD~1"},
		"--all":   nil,
		"nowhere": nil,
	} {
		if got := names(q); !slices.Equal(got, want) {
			t.Errorf("%q: %q, want %q", q, got, want)
		}
	}
}
