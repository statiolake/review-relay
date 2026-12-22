// Package workspace answers what every front-end shows: which files to
// list, and the lines of one file, either as plain text or as a diff against
// a git revision given in `git diff` syntax. A workspace is opened once (its
// root) and asked for any diff of it (WithDiff).
package workspace

import (
	"bytes"
	"cmp"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

// MaxFileSize is the largest file the viewer renders.
const MaxFileSize = 4 << 20

// Workspace is a directory being reviewed, optionally in diff mode.
type Workspace struct {
	Root string // absolute, symlinks resolved
	Git  bool   // Root is the top level of a git work tree
	// DiffArgs are passed to `git diff`. nil means plain file mode.
	DiffArgs []string
	// includeUntracked is set when the diff's new side is the work tree, so
	// files git does not know yet are shown as added.
	includeUntracked bool
	// env is added to git's environment (e.g. GIT_DIR), so a long-running
	// process can serve requests made from shells with different settings.
	env []string
	// bases finds what --branch compares with; every diff of a workspace
	// shares it.
	bases *finder
	// gitDir is the work tree's git directory.
	gitDir string
	// key is the diff's identity when its arguments no longer say it (Pinned).
	key string
	// found is the base of a scope's diff (--branch, a revision).
	found *chosen
}

// Open resolves the workspace containing dir. diffArgs == nil selects plain
// file mode; a non-nil (possibly empty) slice selects diff mode.
func Open(dir string, diffArgs []string) (*Workspace, error) {
	return OpenEnv(dir, diffArgs, nil)
}

// OpenEnv is Open with extra environment variables ("KEY=value") for every
// git command, overriding this process's own.
func OpenEnv(dir string, diffArgs []string, env []string) (*Workspace, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	abs, err = filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, err
	}
	if info, err := os.Stat(abs); err != nil {
		return nil, err
	} else if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", abs)
	}
	w := &Workspace{Root: abs, env: slices.Clone(env), bases: &finder{}}
	top, err := w.runGit(abs, "rev-parse", "--show-toplevel", "--absolute-git-dir")
	if err == nil {
		root, gitDir, _ := strings.Cut(strings.TrimSpace(string(top)), "\n")
		w.gitDir = gitDir
		w.Root, err = filepath.EvalSymlinks(root)
		if err != nil {
			return nil, err
		}
		w.Git = true
	}
	return w.WithDiff(diffArgs)
}

// Root is the workspace root of dir: the top of the git work tree
// containing it (as git, with env, finds it), else dir itself, symlinks
// resolved. Every front-end names a review by it, so they all find one.
func Root(dir string, env []string) (string, error) {
	w, err := OpenEnv(dir, nil, env)
	if err != nil {
		return "", err
	}
	return w.Root, nil
}

// WithDiff is the same workspace showing another diff: diffArgs are `git
// diff` arguments, nil selects plain file mode, and a lone "--branch" is
// what the branch changes (BranchFlag). The arguments are tried once, so a
// typo fails here.
func (w *Workspace) WithDiff(diffArgs []string) (*Workspace, error) {
	d := &Workspace{Root: w.Root, Git: w.Git, gitDir: w.gitDir, env: w.env, bases: w.bases}
	if diffArgs == nil {
		return d, nil
	}
	if !w.Git {
		return nil, w.notGit()
	}
	if slices.Contains(diffArgs, BranchFlag) {
		if len(diffArgs) != 1 {
			return nil, errors.New("--branch takes no other diff arguments; use --merge-base BASE to name the base")
		}
		base, err := w.baseBranch()
		if err != nil {
			return nil, err
		}
		return d.from(base), nil
	}
	d.DiffArgs = slices.Clone(diffArgs)
	d.includeUntracked = comparesWithWorkTree(diffArgs)
	if _, err := d.runGit(d.Root, d.diffCommand("--raw")...); err != nil {
		return nil, err
	}
	return d, nil
}

// from has d show the diff from base to the work tree.
func (d *Workspace) from(base chosen) *Workspace {
	d.found = &base
	d.includeUntracked = true
	switch {
	case base.from.rewritten: // no name of the base's gives where it was left
		d.DiffArgs = []string{base.from.commit}
	case base.ref != "":
		d.DiffArgs = []string{"--merge-base", base.name}
	default:
		d.DiffArgs = []string{base.name}
	}
	return d
}

// BranchFlag, alone, diffs what the branch changes, uncommitted work
// included: from where it left the base baseBranch finds.
const BranchFlag = "--branch"

// WithScope is the same workspace showing a front-end's scope (ParseScope).
func (w *Workspace) WithScope(scope []string) (*Workspace, error) {
	args, err := ParseScope(scope)
	if err != nil {
		return nil, err
	}
	if !w.Git || args[0] == BranchFlag {
		return w.WithDiff(args)
	}
	base, err := w.scopeBase(args[len(args)-1])
	if err != nil {
		return nil, err
	}
	if len(args) == 2 && base.ref == "" { // --merge-base of what is no branch
		return w.WithDiff([]string{"--merge-base", base.name})
	}
	return (&Workspace{Root: w.Root, Git: w.Git, gitDir: w.gitDir, env: w.env, bases: w.bases}).from(base), nil
}

// ParseScope checks a scope: a diff whose right side is the work tree, in
// one of the forms a front-end offers — "--branch" (what the branch
// changes), a revision X ("HEAD": what is not committed; a branch: from
// where this one left it), or "--merge-base X" (from the merge base of X
// and HEAD, whatever X is). Anything else (a
// range X..Y, --cached, other flags) is refused with a sentence saying what
// to write, rather than drawn as something it is not.
func ParseScope(scope []string) ([]string, error) {
	const forms = "--branch, HEAD, a revision X, or --merge-base X"
	revision := func(x string) error {
		quoted := strconv.Quote(x)
		switch {
		case x == "":
			return errors.New("name a revision to diff against: " + forms)
		case strings.Contains(x, ".."):
			return fmt.Errorf("%s is a range, and a scope's right side is always the work tree: write X or --merge-base X", quoted)
		case strings.HasPrefix(x, "-") || strings.ContainsFunc(x, unicode.IsSpace):
			return fmt.Errorf("%s is not a revision: a scope is %s", quoted, forms)
		}
		return nil
	}
	switch {
	case len(scope) == 1 && scope[0] == BranchFlag:
		return []string{BranchFlag}, nil
	case len(scope) == 1:
		return []string{scope[0]}, revision(scope[0])
	case len(scope) == 2 && scope[0] == "--merge-base":
		return []string{"--merge-base", scope[1]}, revision(scope[1])
	case len(scope) == 0:
		return nil, errors.New("name a scope: " + forms)
	}
	return nil, fmt.Errorf("%s is not a scope: a scope is %s", strconv.Quote(strings.Join(scope, " ")), forms)
}

// Base is what a diff whose right side is the work tree is taken against:
// the revision as named (the base --branch found, for it), the commit, and
// how it was chosen.
type Base struct {
	Name   string `json:"name"`
	Commit string `json:"commit"`
	// By is ByChoice, ByPullRequest, ByNearest or ByDefault for --branch,
	// else ByName.
	By string `json:"by"`
	// PullRequest is the number of the pull request whose base it is.
	PullRequest int `json:"pullRequest,omitempty"`
	// Tied counts the other branches that fit as well: they too have the
	// commit this one was cut from.
	Tied int `json:"tied,omitempty"`
	// Rewritten is that the base was rewritten since this branch was cut
	// from it: Commit is where that was, no longer in it.
	Rewritten bool `json:"rewritten,omitempty"`
	// Doubt is why the base chosen, or a pull request's, could not be known
	// or taken, so that this may not be it.
	Doubt *Sentence `json:"doubt,omitempty"`
	// Asking is that GitHub is being asked for the pull request, whose base
	// may correct this one.
	Asking bool `json:"asking,omitempty"`
	// Guess is that no record says where the branch was made (a clone of it,
	// a detached HEAD, a reflog expired): history alone does, and it has
	// other candidates, which are the first of Others.
	Guess bool `json:"guess,omitempty"`
	// Others are other bases to compare with (--branch's).
	Others []Other `json:"others,omitempty"`
}

// How says how the base was chosen, for a person: "" for the one named.
func (b Base) How() string {
	how := ""
	switch b.By {
	case ByPullRequest:
		how = fmt.Sprintf("the base of pull request #%d", b.PullRequest)
	case ByChoice:
		how = "chosen for this branch"
	case ByNearest:
		how = "the branch this one was cut from"
	case ByDefault:
		how = "the default branch"
	}
	if b.Tied > 0 {
		how += fmt.Sprintf(", as %d more may be", b.Tied)
	}
	if b.Rewritten {
		how += ", rewritten since"
	}
	if b.Guess {
		how += ", as history alone tells: this clone has no record of where it was made"
		var names []string
		for _, one := range b.Others {
			names = append(names, one.Name)
		}
		if len(names) > 0 {
			how += "; it may be " + strings.Join(names, " or ")
		}
	}
	if b.Doubt != nil {
		how += "; it may be another: " + b.Doubt.Text
	}
	return how
}

// Base names the diff's base when it compares one revision (or the merge
// base with one, --merge-base X) with the work tree; nil otherwise (file
// mode, a range, --cached, the index).
func (w *Workspace) Base() (*Base, error) {
	if !w.DiffMode() || !w.includeUntracked {
		return nil, nil
	}
	if f := w.found; f != nil {
		return &Base{
			Name: f.name, Commit: f.from.commit, By: f.by, PullRequest: f.pullRequest, Tied: f.tied,
			Rewritten: f.from.rewritten, Doubt: f.doubt, Asking: f.asking, Guess: f.guess, Others: f.others,
		}, nil
	}
	var revisions []string
	mergeBase := false
	for _, a := range w.revisionArgs() {
		switch {
		case a == "--merge-base":
			mergeBase = true
		case !strings.HasPrefix(a, "-"):
			revisions = append(revisions, a)
		}
	}
	if len(revisions) != 1 {
		return nil, nil
	}
	name := revisions[0]
	commit, err := w.runGit(w.Root, "rev-parse", "--verify", "--quiet", "--end-of-options", name+"^{commit}")
	if err != nil {
		return nil, err
	}
	if mergeBase {
		if commit, err = w.runGit(w.Root, "merge-base", "HEAD", strings.TrimSpace(string(commit))); err != nil {
			return nil, err
		}
	}
	return &Base{Name: name, Commit: strings.TrimSpace(string(commit)), By: ByName}, nil
}

// NormalizeDiffArgs rewrites git diff arguments to a canonical spelling, so
// that equivalent diffs are one: --staged becomes --cached and a trailing
// "--" with no paths after it is dropped. nil (file mode) stays nil and any
// other input stays non-nil.
func NormalizeDiffArgs(args []string) []string {
	if args == nil {
		return nil
	}
	out := make([]string, 0, len(args))
	for i, a := range args {
		if a == "--" {
			out = append(out, args[i:]...) // paths follow; keep them verbatim
			break
		}
		if a == "--staged" {
			a = "--cached"
		}
		out = append(out, a)
	}
	if len(out) > 0 && out[len(out)-1] == "--" {
		out = out[:len(out)-1]
	}
	return out
}

// DiffKey is the identity of a diff of root: equal keys are the same diff,
// with the same reviewed marks.
func DiffKey(root string, diffArgs []string) string {
	if diffArgs == nil {
		return root + "\x00files"
	}
	return root + "\x00diff\x00" + strings.Join(NormalizeDiffArgs(diffArgs), "\x00")
}

// Key is DiffKey of this workspace's diff. One from a branch is that
// branch's, wherever it was left: rewritten, it keeps its reviewed marks.
func (w *Workspace) Key() string {
	if w.key != "" {
		return w.key
	}
	if w.found != nil && w.found.ref != "" {
		return DiffKey(w.Root, []string{"--merge-base", w.found.name})
	}
	return DiffKey(w.Root, w.DiffArgs)
}

// comparesWithWorkTree guesses whether `git diff args` has the work tree as its
// new side: no --cached/--staged, no range, and at most one revision.
func comparesWithWorkTree(args []string) bool {
	revisions := 0
	for _, a := range args {
		switch {
		case a == "--":
			return revisions <= 1
		case a == "--cached" || a == "--staged" || strings.Contains(a, ".."):
			return false
		case !strings.HasPrefix(a, "-"):
			revisions++
		}
	}
	return revisions <= 1
}

// Env is what OpenEnv added to git's environment.
func (w *Workspace) Env() []string { return slices.Clone(w.env) }

// DiffMode reports whether the workspace compares against a revision.
func (w *Workspace) DiffMode() bool { return w.DiffArgs != nil }

// Entry is one file in the tree.
type Entry struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	// Status is a git status letter (A, M, D, R, C, T, U) in diff mode, and
	// empty in file mode.
	Status string `json:"status,omitempty"`
	// Hash identifies the new side's content in diff mode: its git blob id, or
	// DeletedID. A "reviewed" mark holds while it stays the same, so moving the
	// old side (a rebase, say) does not invalidate a review.
	Hash string `json:"hash,omitempty"`
	// Added and Deleted count the lines the diff adds and deletes (an
	// untracked file's lines are all added); absent for a binary file.
	Added   *int `json:"added,omitempty"`
	Deleted *int `json:"deleted,omitempty"`
	// Untracked is a file git does not know yet, listed as added (A).
	Untracked bool `json:"untracked,omitempty"`
	// committed is set when the new side is a git object, not the work tree.
	committed bool
	// conflicted is set for a file a merge left with conflicts (status U)
	// that is still compared as it is, its conflict markers included.
	conflicted bool
}

// DeletedID is the Hash of a file with no new side.
const DeletedID = "deleted"

// blobID is the id git gives content, so work tree files and committed files
// compare equal when their content is.
func blobID(content []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(content))
	h.Write(content)
	return hex.EncodeToString(h.Sum(nil))
}

// Files lists the files to show in the tree, sorted by path.
func (w *Workspace) Files() ([]Entry, error) {
	var entries []Entry
	var err error
	switch {
	case w.DiffMode():
		entries, err = w.changedFiles()
	case w.Git:
		entries, err = w.gitFiles()
	default:
		entries, err = w.walkFiles()
	}
	if err != nil {
		return nil, err
	}
	if entries == nil {
		entries = []Entry{} // an empty list, never JSON null
	}
	slices.SortFunc(entries, func(a, b Entry) int { return strings.Compare(a.Path, b.Path) })
	return entries, nil
}

func (w *Workspace) gitFiles() ([]Entry, error) {
	out, err := w.runGit(w.Root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate")
	if err != nil {
		return nil, err
	}
	var entries []Entry
	for _, p := range splitZ(out) {
		// Tracked files deleted from the work tree are still listed.
		if info, err := os.Lstat(w.abs(p)); err == nil && !info.IsDir() {
			entries = append(entries, Entry{Path: p})
		}
	}
	return entries, nil
}

func (w *Workspace) walkFiles() ([]Entry, error) {
	var entries []Entry
	err := filepath.WalkDir(w.Root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(w.Root, p)
		if err != nil {
			return err
		}
		entries = append(entries, Entry{Path: filepath.ToSlash(rel)})
		return nil
	})
	return entries, err
}

// changedFiles reads the diff's files with two git commands, at once.
func (w *Workspace) changedFiles() ([]Entry, error) {
	var out, others []byte
	var err, othersErr error
	jobs := []func(){func() { out, err = w.runGit(w.Root, w.diffCommand("--raw", "--numstat", "-z", "--no-abbrev")...) }}
	if w.includeUntracked {
		args := append([]string{"ls-files", "-z", "-t", "--others", "--unmerged", "--exclude-standard", "--"}, w.userPathspec()...)
		jobs = append(jobs, func() { others, othersErr = w.runGit(w.Root, args...) })
	}
	together(jobs...)
	if err = cmp.Or(err, othersErr); err != nil {
		return nil, err
	}
	fields := splitZ(out)
	var entries []Entry
	i := 0
	for i < len(fields) && strings.HasPrefix(fields[i], ":") {
		// ":oldmode newmode oldsha newsha STATUS" then one or two paths.
		meta := strings.Fields(strings.TrimPrefix(fields[i], ":"))
		if len(meta) != 5 {
			return nil, fmt.Errorf("unexpected git diff --raw record %q", fields[i])
		}
		status := meta[4][:1]
		e := Entry{Status: status}
		if status == "R" || status == "C" {
			if i+2 >= len(fields) {
				return nil, fmt.Errorf("truncated git diff --raw output")
			}
			e.OldPath, e.Path = fields[i+1], fields[i+2]
			i += 3
		} else {
			if i+1 >= len(fields) {
				return nil, fmt.Errorf("truncated git diff --raw output")
			}
			e.Path = fields[i+1]
			i += 2
		}
		switch {
		case status == "D":
			e.Hash = DeletedID
		case strings.Trim(meta[3], "0") != "":
			e.Hash, e.committed = meta[3], true
		default:
			// git reports an all-zero object id for the work tree side.
			content, err := os.ReadFile(w.abs(e.Path))
			if err != nil {
				return nil, err
			}
			e.Hash = blobID(content)
		}
		entries = append(entries, e)
	}
	counts, err := numstat(fields[i:])
	if err != nil {
		return nil, err
	}
	for i := range entries {
		if c, ok := counts[entries[i].Path]; ok {
			entries[i].Added, entries[i].Deleted = c[0], c[1]
		}
	}
	unmerged := map[string]bool{}
	for _, one := range splitZ(others) {
		// "? path", or "M mode sha stage\tpath" once per side of a conflict.
		if p, ok := strings.CutPrefix(one, "? "); ok {
			content, err := os.ReadFile(w.abs(p))
			if err != nil {
				return nil, err
			}
			e := Entry{Path: p, Status: "A", Hash: blobID(content), Untracked: true}
			if !bytes.Contains(content[:min(len(content), 8000)], []byte{0}) {
				added, deleted := len(SplitLines(string(content))), 0
				e.Added, e.Deleted = &added, &deleted
			}
			entries = append(entries, e)
		} else if _, p, ok := strings.Cut(one, "\t"); ok {
			unmerged[p] = true
		}
	}
	for i := range entries {
		if unmerged[entries[i].Path] && entries[i].Status != "U" {
			entries[i].Status, entries[i].conflicted = "U", true
		}
	}
	return entries, nil
}

// numstat reads git diff --numstat -z's records: each changed file's added
// and deleted lines, by its new path; a binary file's counts are nil.
func numstat(fields []string) (map[string][2]*int, error) {
	counts := map[string][2]*int{}
	for i := 0; i < len(fields); {
		// "added\tdeleted\tpath", or for a rename or copy "added\tdeleted\t"
		// followed by the old and the new path.
		parts := strings.SplitN(fields[i], "\t", 3)
		if len(parts) != 3 {
			return nil, fmt.Errorf("unexpected git diff --numstat record %q", fields[i])
		}
		p := parts[2]
		i++
		if p == "" {
			if i+1 >= len(fields) {
				return nil, errors.New("truncated git diff --numstat output")
			}
			p = fields[i+1]
			i += 2
		}
		var c [2]*int
		if parts[0] != "-" {
			added, err1 := strconv.Atoi(parts[0])
			deleted, err2 := strconv.Atoi(parts[1])
			if err1 != nil || err2 != nil {
				return nil, fmt.Errorf("unexpected git diff --numstat record %q", fields[i-1])
			}
			c = [2]*int{&added, &deleted}
		}
		counts[p] = c
	}
	return counts, nil
}

// Operation is what git has begun in the work tree and not finished: "merge",
// "rebase", "cherry-pick", "revert", or "".
func (w *Workspace) Operation() string {
	for _, one := range [][2]string{
		{"rebase-merge", "rebase"}, {"rebase-apply", "rebase"}, {"MERGE_HEAD", "merge"},
		{"CHERRY_PICK_HEAD", "cherry-pick"}, {"REVERT_HEAD", "revert"},
	} {
		if _, err := os.Stat(filepath.Join(w.gitDir, one[0])); w.Git && err == nil {
			return one[1]
		}
	}
	return ""
}

// revisionArgs are the user's diff arguments before any "--".
func (w *Workspace) revisionArgs() []string {
	if i := slices.Index(w.DiffArgs, "--"); i >= 0 {
		return w.DiffArgs[:i]
	}
	return w.DiffArgs
}

// userPathspec is what the user passed after "--".
func (w *Workspace) userPathspec() []string {
	if i := slices.Index(w.DiffArgs, "--"); i >= 0 {
		return w.DiffArgs[i+1:]
	}
	return nil
}

// Line is one row of a file view. Kind is ' ' (unchanged), '+' (added) or '-'
// (deleted). Old and New are one-based line numbers, 0 when absent; New-1 is
// the zero-based line comments attach to.
type Line struct {
	Kind string `json:"k"`
	Old  int    `json:"o,omitempty"`
	New  int    `json:"n,omitempty"`
	Text string `json:"t"`
}

// View is the rendered content of one file.
type View struct {
	Path    string `json:"path"`
	Status  string `json:"status,omitempty"`
	OldPath string `json:"oldPath,omitempty"`
	// Hash is the new side's id (Entry.Hash) the view was drawn from.
	Hash string `json:"hash,omitempty"`
	// Changed is set when the file is one of the diff's; an unchanged file
	// (and every file in file mode) is drawn as it is.
	Changed bool `json:"changed"`
	// SinceReview is set when Lines compare with the reviewed snapshot rather
	// than the diff's old side.
	SinceReview bool `json:"sinceReview,omitempty"`
	// SinceLines, in the whole diff of a file changed since it was reviewed,
	// are the new side's numbers (one-based) of the lines changed since.
	SinceLines []int `json:"sinceLines,omitempty"`
	// Binary is set for a binary file: Lines is empty.
	Binary bool `json:"binary,omitempty"`
	// Notice explains why Lines is empty or incomplete (binary, too large...).
	Notice string `json:"notice,omitempty"`
	// NoticeCode is which of the notices it is, for a front-end that says it
	// in another language.
	NoticeCode string `json:"noticeCode,omitempty"`
	Lines      []Line `json:"lines"`
	// Version changes whenever anything above changes.
	Version string `json:"version"`
}

// View renders one file. In diff mode, changed files show the whole new file
// with deletions interleaved; unchanged files show their plain content.
func (w *Workspace) View(p string) (View, error) {
	if w.DiffMode() {
		entries, err := w.changedFiles()
		if err != nil {
			return View{}, err
		}
		if i := slices.IndexFunc(entries, func(e Entry) bool { return e.Path == p }); i >= 0 {
			return w.EntryView(entries[i])
		}
	}
	return w.PlainView(p)
}

// PlainView renders a file as it is.
func (w *Workspace) PlainView(p string) (View, error) {
	v, err := w.plainView(p)
	if err != nil {
		return View{}, err
	}
	return WithVersion(v), nil
}

// Pinned is d as it was listed: its old side the commit its base was then,
// wherever the branches go. With Fresh and EntryView, a file of a list that
// is still as listed is drawn without reading the diff's files again.
func (w *Workspace) Pinned(base *Base) *Workspace {
	if w.found == nil {
		return w // its arguments say what it is against, and may say more
	}
	d := *w
	d.key, d.DiffArgs = w.Key(), []string{base.Commit}
	return &d
}

// Fresh is that e's new side is still what it was when it was listed.
func (w *Workspace) Fresh(e Entry) bool {
	if !w.includeUntracked {
		return e.Status != "U"
	}
	content, err := os.ReadFile(w.abs(e.Path))
	if e.Hash == DeletedID {
		return errors.Is(err, fs.ErrNotExist)
	}
	return err == nil && blobID(content) == e.Hash
}

// EntryView renders e, a file of the diff.
func (w *Workspace) EntryView(e Entry) (View, error) {
	v, err := w.diffView(e)
	if err != nil {
		return View{}, err
	}
	return WithVersion(v), nil
}

// NewContent reads the new side of a changed file; a deleted file has none.
func (w *Workspace) NewContent(e Entry) ([]byte, error) {
	switch {
	case e.Hash == DeletedID:
		return nil, nil
	case e.committed:
		return w.runGit(w.Root, "cat-file", "blob", e.Hash)
	default:
		return os.ReadFile(w.abs(e.Path))
	}
}

// ReadBlob reads a blob of the repository by its id; for a sha1 id, the
// content is checked to be that blob's.
func (w *Workspace) ReadBlob(id string) ([]byte, error) {
	content, err := w.runGit(w.Root, "cat-file", "blob", id)
	if err != nil {
		return nil, fmt.Errorf("the blob %s is not in the repository: %w", id, err)
	}
	if len(id) == 40 && blobID(content) != id {
		return nil, fmt.Errorf("the blob %s read back as another", id)
	}
	return content, nil
}

// SinceView renders a changed file against the snapshot taken when it was
// reviewed. New line numbers are the file's own, as in every other view.
func (w *Workspace) SinceView(e Entry, snapshot []byte) (View, error) {
	v := View{Path: e.Path, Status: e.Status, OldPath: e.OldPath, Hash: e.Hash, Changed: true, SinceReview: true, Lines: []Line{}}
	current, err := w.NewContent(e)
	if err != nil {
		return View{}, err
	}
	dir, err := os.MkdirTemp("", "review-relay-since-")
	if err != nil {
		return View{}, err
	}
	defer os.RemoveAll(dir)
	before, after := filepath.Join(dir, "before"), filepath.Join(dir, "after")
	if err := os.WriteFile(before, snapshot, 0o600); err != nil {
		return View{}, err
	}
	if err := os.WriteFile(after, current, 0o600); err != nil {
		return View{}, err
	}
	out, err := w.compareFiles(before, after)
	if err != nil {
		return View{}, err
	}
	if len(out) > 4*MaxFileSize {
		v.Notice = largeDiffNotice
		return WithVersion(v), nil
	}
	lines, binary, err := ParseUnified(out)
	if err != nil {
		return View{}, fmt.Errorf("%s: %w", e.Path, err)
	}
	if binary {
		v.Notice, v.Binary = binaryNotice, true
		return WithVersion(v), nil
	}
	v.Lines = lines
	return WithVersion(v), nil
}

// compareFiles runs git diff --no-index, whose exit status 1 means "differ".
func (w *Workspace) compareFiles(before, after string) ([]byte, error) {
	args := []string{"diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "-U2147483647", "--", before, after}
	out, err := w.runGit(w.Root, args...)
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return out, nil
	}
	return out, err
}

// WithVersion sets v.Version from everything else in v.
func WithVersion(v View) View {
	v.NoticeCode = noticeCodes[v.Notice]
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s\x00%t%t%t\x00%v\x00", v.Path, v.Status, v.OldPath, v.Notice, v.Changed, v.SinceReview, v.Binary, v.SinceLines)
	for _, l := range v.Lines {
		fmt.Fprintf(h, "%s%d,%d\x00%s\x00", l.Kind, l.Old, l.New, l.Text)
	}
	v.Version = hex.EncodeToString(h.Sum(nil))[:16]
	return v
}

func (w *Workspace) plainView(p string) (View, error) {
	v := View{Path: p, Lines: []Line{}}
	lines, notice, err := w.ReadLines(p)
	if err != nil {
		return View{}, err
	}
	v.Notice, v.Binary = notice, notice == binaryNotice
	for i, t := range lines {
		v.Lines = append(v.Lines, Line{Kind: " ", Old: i + 1, New: i + 1, Text: t})
	}
	return v, nil
}

func (w *Workspace) diffView(e Entry) (View, error) {
	v := View{Path: e.Path, Status: e.Status, OldPath: e.OldPath, Hash: e.Hash, Changed: true, Lines: []Line{}}
	switch {
	case e.conflicted:
		v.Notice = conflictNotice
	case e.Status == "U":
		v.Notice = unmergedNotice
		return v, nil
	case e.Untracked:
		lines, notice, err := w.ReadLines(e.Path)
		if err != nil {
			return View{}, err
		}
		v.Notice, v.Binary = notice, notice == binaryNotice
		for i, t := range lines {
			v.Lines = append(v.Lines, Line{Kind: "+", New: i + 1, Text: t})
		}
		return v, nil
	}
	pathspec := []string{":(literal)" + e.Path}
	if e.OldPath != "" {
		pathspec = append(pathspec, ":(literal)"+e.OldPath)
	}
	// Replace the user's pathspec, if any, with exactly this file's paths.
	args := []string{"-c", "core.quotePath=false", "diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "-U2147483647"}
	args = append(append(append(args, w.revisionArgs()...), "--"), pathspec...)
	out, err := w.runGit(w.Root, args...)
	if err != nil {
		return View{}, err
	}
	if len(out) > 4*MaxFileSize {
		v.Notice = largeDiffNotice
		return v, nil
	}
	lines, binary, err := ParseUnified(out)
	if err != nil {
		return View{}, fmt.Errorf("%s: %w", e.Path, err)
	}
	if binary {
		v.Notice, v.Binary = binaryNotice, true
		return v, nil
	}
	if len(lines) == 0 && e.Status != "D" {
		// Pure renames and mode changes have no hunks; show the content.
		plain, notice, err := w.ReadLines(e.Path)
		if err != nil {
			return View{}, err
		}
		v.Notice, v.Binary = notice, notice == binaryNotice
		for i, t := range plain {
			lines = append(lines, Line{Kind: " ", Old: i + 1, New: i + 1, Text: t})
		}
	}
	v.Lines = lines
	return v, nil
}

const (
	binaryNotice    = "Binary file."
	largeNotice     = "File is too large to display."
	largeDiffNotice = "Diff is too large to display."
	MissingNotice   = "File does not exist in the work tree."
	unmergedNotice  = "Unmerged file; resolve the conflict to see its diff."
	conflictNotice  = "Conflicted: the merge left both sides in it, between its markers."
)

var noticeCodes = map[string]string{
	binaryNotice: "binary", largeNotice: "large", largeDiffNotice: "largeDiff",
	MissingNotice: "missing", unmergedNotice: "unmerged", conflictNotice: "conflict",
}

// ReadLines returns the lines of a work tree file. When the file cannot be
// shown as text (missing, binary or too large) it returns no lines and a
// notice; a missing file is a normal state while reviewing, not an error.
func (w *Workspace) ReadLines(p string) (lines []string, notice string, err error) {
	root, err := os.OpenRoot(w.Root)
	if err != nil {
		return nil, "", err
	}
	defer root.Close()
	f, err := root.Open(filepath.FromSlash(p))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, MissingNotice, nil
	}
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, "", err
	}
	if info.IsDir() {
		return nil, "", fmt.Errorf("%s is a directory", p)
	}
	if info.Size() > MaxFileSize {
		return nil, largeNotice, nil
	}
	content := make([]byte, info.Size())
	if _, err := f.ReadAt(content, 0); err != nil && info.Size() > 0 {
		return nil, "", err
	}
	if bytes.IndexByte(content[:min(len(content), 8000)], 0) >= 0 {
		return nil, binaryNotice, nil
	}
	return SplitLines(string(content)), "", nil
}

// SplitLines splits text the way editors number lines: a trailing newline does
// not start a new line, and CRLF counts as one line break.
func SplitLines(text string) []string {
	if text == "" {
		return []string{}
	}
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSuffix(l, "\r")
	}
	return lines
}

// ParseUnified converts `git diff` output for one file into view lines.
func ParseUnified(out []byte) (lines []Line, binary bool, err error) {
	lines = []Line{}
	text := string(out)
	if text == "" {
		return lines, false, nil
	}
	rows := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	i := 0
	for ; i < len(rows) && !strings.HasPrefix(rows[i], "@@"); i++ {
		if strings.HasPrefix(rows[i], "Binary files ") || rows[i] == "GIT binary patch" {
			return nil, true, nil
		}
		if strings.HasPrefix(rows[i], "diff --cc ") || strings.HasPrefix(rows[i], "diff --combined ") {
			return nil, false, errors.New("combined diffs are not supported")
		}
	}
	var oldNo, newNo int
	for ; i < len(rows); i++ {
		row := rows[i]
		if strings.HasPrefix(row, "@@") {
			if _, err := fmt.Sscanf(hunkRanges(row), "-%d +%d", &oldNo, &newNo); err != nil {
				return nil, false, fmt.Errorf("malformed hunk header %q", row)
			}
			if oldNo == 0 {
				oldNo = 1
			}
			if newNo == 0 {
				newNo = 1
			}
			continue
		}
		if strings.HasPrefix(row, "diff --git ") {
			return nil, false, errors.New("diff output covers more than one file")
		}
		if row == "" {
			// Only the final context line of a file with blank content can
			// lose its leading space to trimming; treat it as context.
			row = " "
		}
		t := strings.TrimSuffix(row[1:], "\r")
		switch row[0] {
		case ' ':
			lines = append(lines, Line{Kind: " ", Old: oldNo, New: newNo, Text: t})
			oldNo++
			newNo++
		case '+':
			lines = append(lines, Line{Kind: "+", New: newNo, Text: t})
			newNo++
		case '-':
			lines = append(lines, Line{Kind: "-", Old: oldNo, Text: t})
			oldNo++
		case '\\':
			// "\ No newline at end of file"
		default:
			return nil, false, fmt.Errorf("unexpected diff line %q", row)
		}
	}
	return lines, false, nil
}

// hunkRanges turns "@@ -1,3 +1,4 @@ func" into "-1,3 +1,4" with counts dropped
// so Sscanf sees "-1 +1".
func hunkRanges(header string) string {
	fields := strings.Fields(header)
	if len(fields) < 3 {
		return ""
	}
	strip := func(r string) string { s, _, _ := strings.Cut(r, ","); return s }
	return strip(fields[1]) + " " + strip(fields[2])
}

func (w *Workspace) diffCommand(extra ...string) []string {
	args := []string{"-c", "core.quotePath=false", "diff", "-M"}
	args = append(args, extra...)
	// The user's arguments go last so they can end with their own "--".
	return append(args, w.DiffArgs...)
}

func (w *Workspace) abs(p string) string { return filepath.Join(w.Root, filepath.FromSlash(p)) }

func splitZ(out []byte) []string {
	s := strings.TrimSuffix(string(out), "\x00")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\x00")
}

func (w *Workspace) runGit(dir string, args ...string) ([]byte, error) {
	return w.git(dir, "", args...)
}

// gitWithInput runs git in the root with input on its stdin.
func (w *Workspace) gitWithInput(input string, args ...string) ([]byte, error) {
	return w.git(w.Root, input, args...)
}

func (w *Workspace) git(dir, input string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	if input != "" {
		cmd.Stdin = strings.NewReader(input)
	}
	if len(w.env) > 0 {
		cmd.Env = append(os.Environ(), w.env...)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return out, fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return out, nil
}
