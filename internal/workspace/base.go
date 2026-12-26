package workspace

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// What a branch is compared with (`--branch`). One rule: the base the person
// chose for this branch, else the base of its open pull request, else the
// branch it was cut from. Which that is, history says: walking back from HEAD
// past the commits made on this branch, the first commit that was already
// another branch's is where this one left it (cutFrom). On the default branch
// itself the base is where that was last seen: the remote's, or itself in a
// repository with no remote.
//
// Whatever branch it is, the diff is from where this branch left it
// (departure): the merge base, or, when that branch was rewritten since
// (rebased, amended), its commit from before that this one still stands on.

// How a base was chosen (Base.By).
const (
	// ByChoice is the one the person chose for this branch (ChooseBase).
	ByChoice = "choice"
	// ByPullRequest is the base of the branch's open pull request.
	ByPullRequest = "pullRequest"
	// ByNearest is the branch this one was cut from, by history.
	ByNearest = "nearest"
	// ByDefault is the default branch, HEAD being on it.
	ByDefault = "default"
	// ByName is the branch or revision the scope names.
	ByName = "name"
)

// chosen is a base and how it was found.
type chosen struct {
	name        string // as git takes it: origin/main, feature
	ref         string // the branch it is; "" for any other revision
	from        departed
	by          string
	pullRequest int
	tied        int       // how many more branches fit as well
	doubt       *Sentence // why the choice, or a pull request's base, was not taken
	asking      bool      // GitHub is being asked, and may correct this
	guess       bool      // history alone says so, and has other candidates
	others      []Other
}

// Other is another base this branch may be compared with instead.
type Other struct {
	Name string `json:"name"`
	// By is how it was found: ByPullRequest, ByNearest or ByDefault.
	By string `json:"by"`
	// Commits is how many commits of this branch that one does not have.
	Commits int `json:"commits"`
	// Automatic is the one taken when the person chooses none.
	Automatic bool `json:"automatic,omitempty"`
}

// othersKept is how many other bases are offered.
const othersKept = 4

// departed is where this branch left another: the diff's old side.
type departed struct {
	commit string
	// rewritten is that commit is no longer in the other branch.
	rewritten bool
}

// finder remembers a workspace's base while HEAD, the branches and what is
// configured of this one stay as they are (every request about files names
// its diff anew), and the pull request for prTTL. One finder is shared by
// every diff of a workspace.
type finder struct {
	mu      sync.Mutex
	key     string
	history *history // of key
	// pr is what GitHub said, by branch; asked is those it is being asked
	// about; told is called when it has answered (nil: it is waited for).
	pr    map[string]pullRequest
	asked map[string]bool
	told  func()
	// detached is the base chosen while HEAD is on no branch: git has none
	// to record it on, so it holds until HEAD is on one.
	detached string
}

// prTTL is how long GitHub's answer holds before it is asked again.
const prTTL = 5 * time.Minute

// prTimeout is how long GitHub may take to answer; then the branch this one
// was cut from is taken, and said so.
const prTimeout = 5 * time.Second

// fetchTimeout is how long bringing the pull request's base here may take.
const fetchTimeout = 30 * time.Second

// AskInBackground has GitHub asked without anything waiting for it: the base
// is what is known until it answers, and told is called then.
func (w *Workspace) AskInBackground(told func()) {
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	w.bases.told = told
}

// ForgetBase has the next --branch find its base anew, GitHub asked again:
// the person asked for the review to be read again. What GitHub said last
// holds until it has answered.
func (w *Workspace) ForgetBase() {
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	w.bases.key = ""
	for name, held := range w.bases.pr {
		held.at = time.Time{}
		w.bases.pr[name] = held
	}
}

// branch is a branch of the repository, local or a remote's.
type branch struct {
	ref      string // refs/heads/x, refs/remotes/origin/x
	commit   string
	upstream string // a local branch's upstream, as a ref
}

const heads, remotes = "refs/heads/", "refs/remotes/"

// short is the branch's name without where it is: x of refs/heads/x and of
// refs/remotes/origin/x.
func (b branch) short() string { return shortName(b.ref) }

func shortName(ref string) string {
	if name, ok := strings.CutPrefix(ref, heads); ok {
		return name
	}
	_, name, _ := strings.Cut(strings.TrimPrefix(ref, remotes), "/")
	return name
}

// branches is HEAD, every branch, and git's configuration.
type branches struct {
	head    string // HEAD's commit
	current string // HEAD's branch as a ref (in a rebase, the one rebased); "" when detached
	rebased bool   // current is being rebased: HEAD is detached meanwhile
	all     []branch
	def     string // the default branch, as a ref; "" when there is none
	config  map[string]string
	key     string // changes with anything here that the base depends on
}

// choiceKey is where the person's choice is kept, in the branch's section of
// the repository's configuration: every worktree and front-end of the
// repository finds it, it is renamed with the branch and deleted with it.
// gh and VS Code keep a branch's base there too, under keys of their own.
const choiceKey = "review-relay-base"

var recordKeys = []string{"gh-merge-base", "vscode-merge-base"}

// readBranches reads them with two git commands, at once.
func (w *Workspace) readBranches() (*branches, error) {
	b := &branches{config: map[string]string{}}
	var out, config []byte
	var err error
	together(
		func() {
			out, err = w.runGit(w.Root, "for-each-ref", "--format=%(HEAD)%00%(refname)%00%(objectname)%00%(symref)%00%(upstream)", heads, remotes)
		},
		func() { config, _ = w.runGit(w.Root, "config", "--list", "-z") }, // fails when there is none
	)
	if err != nil {
		return nil, err
	}
	for _, one := range splitZ(config) {
		key, value, _ := strings.Cut(one, "\n")
		b.config[key] = value
	}
	remoteHeads := map[string]string{}
	for line := range strings.Lines(string(out)) {
		f := strings.Split(strings.TrimSuffix(line, "\n"), "\x00")
		if len(f) != 5 {
			return nil, fmt.Errorf("unexpected git for-each-ref line %q", line)
		}
		if f[3] != "" { // refs/remotes/origin/HEAD: a name for another
			remoteHeads[f[1]] = f[3]
			continue
		}
		if f[0] == "*" {
			b.current, b.head = f[1], f[2]
		}
		b.all = append(b.all, branch{ref: f[1], commit: f[2], upstream: f[4]})
	}
	if b.current == "" { // detached, or a branch with no commit
		head, err := w.runGit(w.Root, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")
		if err != nil {
			return nil, sentence("noCommit", "the branch has no commit yet, so there is nothing to compare it with")
		}
		b.head = strings.TrimSpace(string(head))
		if ref := w.rebasing(); ref != "" {
			if _, ok := b.find(ref); ok {
				b.current, b.rebased = ref, true
			}
		}
	}
	b.def = b.defaultBranch(remoteHeads)
	b.key = strings.Join([]string{b.head, b.current, b.def, string(out)}, "\x00")
	for _, key := range recordKeys {
		b.key += "\x00" + b.configured(key)
	}
	return b, nil
}

// configured is a key of the current branch's configuration.
func (b *branches) configured(key string) string {
	if b.current == "" {
		return ""
	}
	return b.config["branch."+shortName(b.current)+"."+key]
}

// rebasing is the branch a rebase in progress will move, as a ref.
func (w *Workspace) rebasing() string {
	for _, dir := range []string{"rebase-merge", "rebase-apply"} {
		if name, err := os.ReadFile(filepath.Join(w.gitDir, dir, "head-name")); err == nil {
			return strings.TrimSpace(string(name))
		}
	}
	return ""
}

func (b *branches) find(ref string) (branch, bool) {
	i := slices.IndexFunc(b.all, func(one branch) bool { return one.ref == ref })
	if i < 0 {
		return branch{}, false
	}
	return b.all[i], true
}

// defaultBranch is the default branch of the upstream or origin remote (a
// remote that does not say has it under the other's name, or a usual one),
// else a local one, else the repository's only branch.
func (b *branches) defaultBranch(remoteHeads map[string]string) string {
	var usual []string
	for _, remote := range []string{"upstream", "origin"} {
		if ref := remoteHeads[remotes+remote+"/HEAD"]; ref != "" {
			usual = append(usual, shortName(ref))
		}
	}
	usual = append(usual, "main", "master")
	if name := b.config["init.defaultbranch"]; name != "" {
		usual = append(usual, name)
	}
	var refs []string
	for _, remote := range []string{"upstream", "origin"} {
		refs = append(refs, remoteHeads[remotes+remote+"/HEAD"])
		for _, name := range usual {
			refs = append(refs, remotes+remote+"/"+name)
		}
	}
	for _, name := range usual {
		refs = append(refs, heads+name)
	}
	if len(b.all) == 1 {
		refs = append(refs, b.all[0].ref)
	}
	for _, ref := range refs {
		if _, ok := b.find(ref); ok {
			return ref
		}
	}
	return ""
}

// isDefault is that one is the default branch, here or on any remote.
func (b *branches) isDefault(one branch) bool {
	return b.def != "" && one.short() == shortName(b.def)
}

// copies are the current branch where it was pushed: a remote's branch of
// its name, or its upstream when that is named after it (user/x for x). An
// upstream of another name is not one: `git switch -c x origin/develop`
// makes the branch x was cut from its upstream.
func (b *branches) copies() []string {
	if b.current == "" {
		return nil
	}
	name := shortName(b.current)
	self, _ := b.find(b.current)
	var refs []string
	for _, one := range b.all {
		pushed := one.short() == name || one.ref == self.upstream && strings.HasSuffix(one.short(), "/"+name)
		if one.ref != b.current && pushed {
			refs = append(refs, one.ref)
		}
	}
	return refs
}

// ChooseBase keeps name (a branch, or any revision) as the current branch's
// base; "" has it found again. On a detached HEAD it is kept here, while
// HEAD is on no branch.
func (w *Workspace) ChooseBase(name string) error {
	if !w.Git {
		return w.notGit()
	}
	b, err := w.readBranches()
	if err != nil {
		return err
	}
	if b.current == "" {
		if name != "" {
			if name, _, err = w.named(b, name); err != nil {
				return err
			}
		}
		w.bases.mu.Lock()
		defer w.bases.mu.Unlock()
		w.bases.detached = name
		return nil
	}
	key := "branch." + shortName(b.current) + "." + choiceKey
	if name == "" {
		if b.configured(choiceKey) == "" {
			return nil
		}
		_, err = w.runGit(w.Root, "config", "--local", "--unset-all", key)
		return err
	}
	if name, _, err = w.named(b, name); err != nil {
		return err
	}
	_, err = w.runGit(w.Root, "config", "--local", "--replace-all", key, name)
	return err
}

// baseBranch is what --branch compares with: see the top of this file.
func (w *Workspace) baseBranch() (chosen, error) {
	b, err := w.readBranches()
	if err != nil {
		return chosen{}, err
	}
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	pr, asking := w.pullRequestOf(b)
	h := w.historyOf(b)
	doubt := pr.doubt

	name := b.configured(choiceKey)
	if b.current != "" {
		w.bases.detached = ""
	} else {
		name = w.bases.detached
	}
	var found chosen
	if name != "" {
		full, ref, err := w.named(b, name)
		if err == nil {
			found = chosen{name: full, ref: ref, by: ByChoice}
			found.from, err = h.departure(ref, full)
		}
		if err != nil {
			found = chosen{}
			doubt = sentence("choiceGone", fmt.Sprintf("%s, chosen as this branch's base, cannot be compared with now: %v", name, err), name)
		}
	}
	var requested chosen
	if pr.number != 0 {
		ref, gone := w.pullRequestBase(b, pr)
		if gone == nil {
			requested = chosen{name: w.nameOf(ref), ref: ref, by: ByPullRequest, pullRequest: pr.number}
			requested.from, err = h.departure(ref, requested.name)
			if err != nil {
				return chosen{}, err
			}
		} else if doubt == nil {
			doubt = gone
		}
	}
	cut, err := h.cutFrom()
	automatic := requested
	if automatic.by == "" {
		automatic = cut
	}
	if found.by == "" {
		if automatic.by == "" {
			return chosen{}, err
		}
		found = automatic
	}
	found.doubt, found.asking = doubt, asking
	found.others, err = h.others(found, automatic, requested, cut)
	return found, err
}

// history is what was made of the branches while a key holds; what is worked
// out of it is kept.
type history struct {
	w *Workspace
	b *branches
	// made are the commits made on this branch, as its reflog has them: a
	// branch that has one got it from here.
	made map[string]bool
	// recorded are the branches this one was made from, as its configuration
	// (gh's and VS Code's key for a branch's base, its upstream) and its
	// reflog say. One the default branch has all of is not among them:
	// merged, it is no longer what this branch is compared with.
	recorded []string
	merged   []string // those it leaves out
	// past are the branches a commit was once the tip of: a remote's, as
	// fetched and pushed, and one that is only here.
	past map[string][]string
	// settled is that the reflog says where this branch was made. In a clone
	// of it, or with HEAD on none, it does not.
	settled bool

	left   map[string]departed
	counts map[string][2]int
	cut    *chosen
	cutErr error
	near   []branch // those cutFrom chose among; for a guess every candidate, the nearest first
}

// historyOf is b's history, the one held when nothing changed.
func (w *Workspace) historyOf(b *branches) *history {
	if w.bases.history != nil && w.bases.key == b.key {
		return w.bases.history
	}
	h := &history{w: w, b: b, made: map[string]bool{}, past: map[string][]string{}, left: map[string]departed{}, counts: map[string][2]int{}}
	h.readRecords()
	w.bases.key, w.bases.history = b.key, h
	return h
}

// readRecords reads what the configuration and the reflogs say. A repository
// may have no reflog (a new clone): then history alone decides.
func (h *history) readRecords() {
	b := h.b
	var said []string
	for _, key := range recordKeys {
		said = append(said, b.configured(key))
	}
	self, _ := b.find(b.current)
	copies := b.copies()
	if !slices.Contains(copies, self.upstream) {
		said = append(said, self.upstream)
	}

	out, _ := h.w.runGit(h.w.Root, "log", "-g", "--format=%gD%x00%H%x00%gs", "HEAD", "--branches", "--remotes", "--")
	names := []string{shortName(b.current)} // this branch's, renamed ones too
	created, madeAt := "", ""
	type move struct{ from, to string }
	var moves []move // HEAD's, the newest first
	for line := range strings.Lines(string(out)) {
		f := strings.SplitN(strings.TrimSuffix(line, "\n"), "\x00", 3)
		at := strings.LastIndex(f[0], "@{")
		if len(f) != 3 || at < 0 {
			continue
		}
		ref, commit, entry := f[0][:at], f[1], f[2]
		if ref == "HEAD" {
			if rest, ok := strings.CutPrefix(entry, "checkout: moving from "); ok {
				from, to, _ := strings.Cut(rest, " to ")
				moves = append(moves, move{from, to})
			}
			continue
		}
		one, ok := h.logged(ref)
		switch {
		case !ok || slices.Contains(copies, one.ref):
		case one.ref == b.current:
			if from, ok := strings.CutPrefix(entry, "branch: Created from "); ok {
				created, madeAt = from, commit
			} else if from, _, ok := cutTwo(entry, "Branch: renamed ", " to "); ok {
				names = append(names, shortName(from))
			} else if makes(entry, commit) {
				h.made[commit] = true
			}
		case strings.HasPrefix(one.ref, remotes), makes(entry, commit) && h.onlyHere(one):
			h.past[commit] = append(h.past[commit], one.ref)
		}
	}
	if created == "HEAD" { // made where HEAD was: on the branch HEAD first left for this one
		created = ""
		for _, one := range moves {
			if slices.Contains(names, one.to) {
				created = one.from
			}
		}
	}
	h.settled = madeAt != "" && !slices.ContainsFunc(names, func(name string) bool {
		return created == name || strings.HasSuffix(created, "/"+name) // git switch x, of origin/x
	})
	for _, name := range append(said, created) {
		for _, one := range b.called(name) {
			if one.ref == b.current || slices.Contains(copies, one.ref) {
				continue
			}
			// A clone's remote branches have no reflog of what they were then.
			if name == created && (strings.HasPrefix(one.ref, remotes) || h.onlyHere(one)) {
				h.past[madeAt] = append(h.past[madeAt], one.ref)
			}
			if one.ref == b.def || slices.Contains(h.recorded, one.ref) {
				continue
			}
			if b.def != "" && h.has(b.def, one.commit) {
				h.merged = append(h.merged, one.ref)
				continue
			}
			h.recorded = append(h.recorded, one.ref)
		}
	}
}

// logged is the branch a reflog's name (%gD: as short as it is unambiguous)
// stands for.
func (h *history) logged(name string) (branch, bool) {
	for _, prefix := range []string{"", heads, remotes, "refs/"} {
		if one, ok := h.b.find(prefix + name); ok {
			return one, true
		}
	}
	return branch{}, false
}

func cutTwo(s, prefix, between string) (before, after string, ok bool) {
	rest, ok := strings.CutPrefix(s, prefix)
	if !ok {
		return "", "", false
	}
	return strings.Cut(rest, between)
}

// makes is that a reflog's entry made commit there, rather than moved the
// branch to a commit from elsewhere.
func makes(entry, commit string) bool {
	if strings.HasSuffix(entry, "Fast-forward") || strings.HasSuffix(entry, " onto "+commit) {
		return false
	}
	return slices.ContainsFunc([]string{"commit", "cherry-pick", "revert", "rebase", "merge", "pull", "am"}, func(verb string) bool {
		rest, ok := strings.CutPrefix(entry, verb)
		return ok && (strings.HasPrefix(rest, ":") || strings.HasPrefix(rest, " "))
	})
}

// onlyHere is a branch no remote has, nor the default one: of one that is
// elsewhere, what it was there is its past. (A commit made on main by
// mistake, and taken back, was never main's.)
func (h *history) onlyHere(one branch) bool {
	return !h.b.isDefault(one) && !slices.ContainsFunc(h.b.all, func(other branch) bool {
		return strings.HasPrefix(other.ref, remotes) && other.short() == one.short()
	})
}

// called are the branches a name may stand for: as git takes it, else a
// remote's by its name alone (gh's records).
func (b *branches) called(name string) []branch {
	if name == "" {
		return nil
	}
	var some []branch
	for _, ref := range []string{name, heads + name, remotes + name} {
		if one, ok := b.find(ref); ok {
			some = append(some, one)
		}
	}
	if len(some) == 0 {
		some = filter(b.all, func(one branch) bool { return one.short() == name })
	}
	return some
}

// has is that ref has commit in its history.
func (h *history) has(ref, commit string) bool {
	_, err := h.w.runGit(h.w.Root, "merge-base", "--is-ancestor", commit, ref)
	return err == nil
}

// cutFrom is the branch HEAD's was cut from.
//
// The default branch and the recorded ones are taken to have a commit
// however they got it. Any other branch only when the commit is on its own
// line (first parents): one that merged this branch has its commits, and is
// not its parent. The branch's own commits are never where it was cut: the
// branch that has one was cut from this one, or is a copy of it.
//
// Several can have the commit. Of these the one HEAD has the fewest commits
// of its own against, then the recorded one, the default, the one that has
// gone the least beyond it, and the first by name.
func (h *history) cutFrom() (chosen, error) {
	if h.cut == nil && h.cutErr == nil {
		found, err := h.findCut()
		if h.cutErr = err; err == nil {
			h.cut = &found
		}
	}
	if h.cutErr != nil {
		return chosen{}, h.cutErr
	}
	return *h.cut, nil
}

func (h *history) findCut() (chosen, error) {
	b, w := h.b, h.w
	if b.current != "" && b.def != "" && shortName(b.current) == shortName(b.def) {
		found := chosen{name: w.nameOf(b.def), ref: b.def, by: ByDefault}
		var err error
		found.from, err = h.departure(found.ref, found.name)
		return found, err
	}
	copies := b.copies()
	var known, others []branch
	for _, one := range b.all {
		switch {
		case one.ref == b.current || slices.Contains(copies, one.ref):
		case b.isDefault(one) || slices.Contains(h.recorded, one.ref):
			known = append(known, one)
		default:
			others = append(others, one)
		}
	}
	line, fork, err := w.ownLine(b.head, known)
	if err != nil {
		return chosen{}, err
	}
	start := h.pastOwn(line)
	// at is how far back one's commit is: the nearest wins.
	at := len(line)
	if fork == "" {
		at = len(line) + 1
	}
	var near []branch
	past := false
	// candidates are those on this branch's line, and how far back.
	type candidate struct {
		branch
		at int
	}
	var candidates []candidate
	if start < len(line) {
		lines, err := w.meets(line, fork, others)
		if err != nil {
			return chosen{}, err
		}
		for i, one := range others {
			if j := lines[i]; j == 0 || j >= start && j > 0 {
				candidates = append(candidates, candidate{one, j})
			}
			// One that has HEAD was cut from it later, or is it under another name.
			if j := lines[i]; j >= max(start, 1) && j <= at {
				if j < at {
					at, near = j, nil
				}
				near = append(near, one)
			}
		}
		for j := max(start, 1); j < min(at, len(line)); j++ {
			for _, ref := range h.past[line[j]] {
				// One that has it still was looked at above: it has more of this line.
				if one, _ := b.find(ref); !past && !h.has(ref, line[j]) {
					at, near, past = j, []branch{one}, true
				}
			}
			if past {
				break
			}
		}
	}
	if len(near) == 0 {
		if fork == "" {
			return chosen{}, w.noShared("")
		}
		near = filter(known, func(one branch) bool { return h.has(one.ref, fork) })
	}
	h.near = near
	if err := h.count(near); err != nil {
		return chosen{}, err
	}
	compare := func(x, y branch) int { return h.compare(x, y) }
	best := slices.MinFunc(near, compare)
	// The same branch elsewhere (local, on a remote) is no other, and a
	// recorded parent is no guess.
	names := map[string]bool{best.short(): true}
	if !slices.Contains(h.recorded, best.ref) {
		for _, one := range near {
			if h.counts[one.ref][0] == h.counts[best.ref][0] {
				names[one.short()] = true
			}
		}
	}
	found := chosen{name: w.nameOf(best.ref), ref: best.ref, by: ByNearest, tied: len(names) - 1}
	if !h.settled && len(candidates) > 0 && !slices.Contains(h.recorded, best.ref) {
		found.guess = true
		slices.SortStableFunc(candidates, func(x, y candidate) int { return cmp.Compare(x.at, y.at) })
		h.near = nil
		for _, one := range candidates[:min(len(candidates), 2*othersKept)] {
			h.near = append(h.near, one.branch)
		}
		if err := h.count(h.near); err != nil {
			return chosen{}, err
		}
	}
	found.from, err = h.departure(found.ref, found.name)
	return found, err
}

// compare orders the branches that may be the one this was cut from.
func (h *history) compare(x, y branch) int {
	rank := func(one branch) int {
		switch {
		case slices.Contains(h.recorded, one.ref):
			return 0
		case one.ref == h.b.def:
			return 1
		case h.b.isDefault(one):
			return 2
		}
		return 3
	}
	return cmp.Or(
		cmp.Compare(h.counts[x.ref][0], h.counts[y.ref][0]),
		cmp.Compare(rank(x), rank(y)),
		cmp.Compare(h.counts[x.ref][1], h.counts[y.ref][1]),
		strings.Compare(x.ref, y.ref),
	)
}

// pastOwn is the first of line, HEAD's commits from the newest, that is
// older than every one made on this branch.
func (h *history) pastOwn(line []string) int {
	for i, commit := range slices.Backward(line) {
		if h.made[commit] {
			return i + 1
		}
	}
	return 0
}

// departure is where HEAD left ref: their merge base, or a later commit ref
// was once at and was rewritten since. A revision that is no branch is
// compared with as it is.
func (h *history) departure(ref, name string) (departed, error) {
	if left, ok := h.left[name]; ok {
		return left, nil
	}
	w := h.w
	if ref == "" {
		out, err := w.runGit(w.Root, "rev-parse", "--verify", "--end-of-options", name+"^{commit}")
		return departed{commit: strings.TrimSpace(string(out))}, err
	}
	out, err := w.runGit(w.Root, "merge-base", h.b.head, ref)
	if err != nil {
		return departed{}, w.noShared(name)
	}
	left := departed{commit: strings.TrimSpace(string(out))}
	var tips []string
	for commit, refs := range h.past {
		if slices.Contains(refs, ref) {
			tips = append(tips, commit)
		}
	}
	if len(tips) > 0 && left.commit != h.b.head {
		line, _, err := w.ownLine(h.b.head, []branch{{commit: left.commit}})
		if err != nil {
			return departed{}, err
		}
		for _, commit := range line[min(max(h.pastOwn(line), 1), len(line)):] {
			if slices.Contains(tips, commit) {
				left = departed{commit: commit, rewritten: true}
				break
			}
		}
	}
	h.left[name] = left
	return left, nil
}

// count works out, for each of some, how many commits HEAD has and it does
// not, and the other way.
func (h *history) count(some []branch) error {
	var mu sync.Mutex
	var failed error
	var jobs []func()
	for _, one := range some {
		if _, ok := h.counts[one.ref]; ok {
			continue
		}
		jobs = append(jobs, func() {
			out, err := h.w.runGit(h.w.Root, "rev-list", "--left-right", "--count", h.b.head+"..."+one.commit, "--")
			var n [2]int
			if f := strings.Fields(string(out)); err == nil && len(f) == 2 {
				n[0], _ = strconv.Atoi(f[0])
				n[1], _ = strconv.Atoi(f[1])
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed = err
			}
			h.counts[one.ref] = n
		})
	}
	together(jobs...)
	return failed
}

// others are the other bases to offer beside found: the automatic one when
// the person chose, the pull request's, the one this was cut from, the
// recorded ones, the default branch, and the next nearest (for a guess,
// before the default branch, which keeps its place).
func (h *history) others(found, automatic, requested, cut chosen) ([]Other, error) {
	type offer struct {
		one branch
		by  string
	}
	var offers []offer
	room := othersKept
	add := func(ref, by string) {
		one, ok := h.b.find(ref)
		if !ok || len(offers) >= room || ref == found.ref {
			return
		}
		if slices.ContainsFunc(offers, func(o offer) bool { return o.one.short() == one.short() }) {
			return
		}
		// The same branch elsewhere, at the same place, is no other choice.
		if same, ok := h.b.find(found.ref); ok && same.short() == one.short() && same.commit == one.commit {
			return
		}
		offers = append(offers, offer{one, by})
	}
	add(automatic.ref, automatic.by)
	add(requested.ref, requested.by)
	add(cut.ref, cut.by)
	for _, ref := range h.recorded {
		add(ref, ByNearest)
	}
	near := slices.Clone(h.near)
	slices.SortFunc(near, h.compare)
	addNear := func() {
		for _, one := range near {
			add(one.ref, ByNearest)
		}
	}
	if cut.guess {
		room--
		addNear()
		room++
	}
	if h.b.def != h.b.current {
		add(h.b.def, ByDefault)
	}
	for _, ref := range h.merged {
		add(ref, ByNearest)
	}
	addNear()
	some := make([]branch, len(offers))
	for i, o := range offers {
		some[i] = o.one
	}
	if err := h.count(some); err != nil {
		return nil, err
	}
	list := make([]Other, len(offers))
	for i, o := range offers {
		list[i] = Other{Name: h.w.nameOf(o.one.ref), By: o.by, Commits: h.counts[o.one.ref][0], Automatic: o.one.ref == automatic.ref}
	}
	return list, nil
}

func filter(all []branch, keep func(branch) bool) []branch {
	return slices.DeleteFunc(slices.Clone(all), func(one branch) bool { return !keep(one) })
}

// together runs jobs at once, a few at a time, and waits for them.
func together(jobs ...func()) {
	var wait sync.WaitGroup
	slots := make(chan struct{}, 8)
	for _, job := range jobs {
		wait.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			job()
		})
	}
	wait.Wait()
}

// ownLine walks back from head along first parents through the commits none
// of others has: line, the newest first, and fork, the first one some has
// ("" when none is).
func (w *Workspace) ownLine(head string, others []branch) (line []string, fork string, err error) {
	var in strings.Builder
	fmt.Fprintln(&in, head)
	for _, one := range others {
		fmt.Fprintf(&in, "^%s\n", one.commit)
	}
	out, err := w.gitWithInput(in.String(), "rev-list", "--first-parent", "--parents", "--stdin")
	if err != nil {
		return nil, "", err
	}
	fork = head
	for row := range strings.Lines(string(out)) {
		f := strings.Fields(row)
		if f[0] != fork {
			return nil, "", fmt.Errorf("git rev-list --first-parent left HEAD's line at %s", f[0])
		}
		line = append(line, f[0])
		if len(f) == 1 {
			return line, "", nil // the first commit of a history of its own
		}
		fork = f[1]
	}
	return line, fork, nil
}

// meets is, for each of others, where its own line (first parents) first
// meets line, HEAD's down to fork: an index, -1 for one that does not.
func (w *Workspace) meets(line []string, fork string, others []branch) ([]int, error) {
	if len(others) == 0 {
		return nil, nil
	}
	index := map[string]int{}
	for i, commit := range line {
		index[commit] = i
	}
	var in strings.Builder
	if fork != "" {
		fmt.Fprintf(&in, "^%s\n", fork)
	}
	for _, one := range others {
		fmt.Fprintln(&in, one.commit)
	}
	out, err := w.gitWithInput(in.String(), "rev-list", "--first-parent", "--parents", "--stdin")
	if err != nil {
		return nil, err
	}
	parent := map[string]string{}
	for row := range strings.Lines(string(out)) {
		if f := strings.Fields(row); len(f) > 1 {
			parent[f[0]] = f[1]
		}
	}
	found := map[string]int{}
	meet := make([]int, len(others))
	for i, one := range others {
		var walked []string
		at := -1
		for commit := one.commit; commit != ""; commit = parent[commit] {
			if j, ok := index[commit]; ok {
				at = j
				break
			}
			if j, ok := found[commit]; ok {
				at = j
				break
			}
			walked = append(walked, commit)
		}
		for _, commit := range walked {
			found[commit] = at
		}
		meet[i] = at
	}
	return meet, nil
}

// pullRequestOf is what GitHub said of the current branch's pull request,
// and whether it is being asked: again when that is older than prTTL, in the
// background when someone is told of the answer.
func (w *Workspace) pullRequestOf(b *branches) (pr pullRequest, asking bool) {
	if !b.mayHavePullRequest() {
		return pullRequest{}, false
	}
	f, name := w.bases, shortName(b.current)
	if f.pr == nil {
		f.pr, f.asked = map[string]pullRequest{}, map[string]bool{}
	}
	held := f.pr[name]
	// In a rebase HEAD is on no branch, and gh would not know which: what was
	// said before holds.
	if time.Since(held.at) <= prTTL || b.rebased || f.asked[name] {
		return held, f.asked[name]
	}
	if f.told == nil {
		f.pr[name] = w.askPullRequest(b, held)
		// Its base may have been fetched.
		if now, err := w.readBranches(); err == nil {
			*b = *now
		}
		return f.pr[name], false
	}
	f.asked[name] = true
	go func() {
		answer := w.askPullRequest(b, held)
		// gh answers for the branch HEAD is on: one left meanwhile is asked
		// about when HEAD is on it again.
		now, err := w.runGit(w.Root, "symbolic-ref", "--quiet", "HEAD")
		f.mu.Lock()
		delete(f.asked, name)
		if err == nil && strings.TrimSpace(string(now)) == b.current {
			f.pr[name] = answer
		}
		told := f.told
		f.mu.Unlock()
		told()
	}()
	return held, true
}

// mayHavePullRequest is false for a branch that is nowhere but here: it was
// never pushed, nor fetched as a pull request's (gh pr checkout of a fork's
// follows refs/pull/N/head or the fork's URL, which no remote's branch
// stands for).
func (b *branches) mayHavePullRequest() bool {
	if b.current == "" {
		return false
	}
	if len(b.copies()) > 0 {
		return true
	}
	self, _ := b.find(b.current)
	return self.upstream == "" && b.configured("merge") != ""
}

// nameOf is ref as the person writes it, and git takes it for that ref
// alone (heads/x where a tag is named x too).
func (w *Workspace) nameOf(ref string) string {
	out, err := w.runGit(w.Root, "for-each-ref", "--format=%(refname:short)", ref)
	if name := strings.TrimSpace(string(out)); err == nil && name != "" && !strings.Contains(name, "\n") {
		return name
	}
	return ref
}

// pullRequest is what GitHub said of a branch's open pull request.
type pullRequest struct {
	number     int
	base       string    // the base's branch name
	repository string    // the base's repository, OWNER/NAME
	doubt      *Sentence // why GitHub could not say, or its base not be fetched
	at         time.Time
}

// askPullRequest asks GitHub, with the person's gh, for the open pull
// request of the current branch. That it could not say is told (doubt),
// unless it said before (held): that holds. In a repository that is not
// GitHub's there is nothing to ask it for. The pull request's base is as
// GitHub has it once this returns (fetchBase).
func (w *Workspace) askPullRequest(b *branches, held pullRequest) (pr pullRequest) {
	defer func() {
		if pr.doubt != nil && !b.onGitHub() {
			pr.doubt = nil
		}
		if pr.doubt != nil && pr.number == 0 && held.number != 0 {
			pr = held
		}
		pr.at = time.Now()
	}()
	unknown := func(code, text string, values ...string) pullRequest {
		return pullRequest{doubt: sentence(code, text, values...)}
	}
	ctx, cancel := context.WithTimeout(context.Background(), prTimeout)
	defer cancel()
	out, said, err := w.runGh(ctx, "pr", "view", "--json", "number,baseRefName,state,url")
	switch {
	case ctx.Err() != nil:
		return unknown("ghTimeout", fmt.Sprintf("gh pr view did not answer in %s", prTimeout), strconv.Itoa(int(prTimeout.Seconds())))
	case errors.Is(err, exec.ErrNotFound):
		return unknown("noGh", "gh is not installed (or not on PATH)")
	case err != nil:
		if strings.Contains(said, "no pull requests found") {
			return pullRequest{}
		}
		first, _, _ := strings.Cut(said, "\n")
		first = cmp.Or(first, err.Error())
		return unknown("ghFailed", "gh pr view: "+first, first)
	}
	var view struct {
		Number      int    `json:"number"`
		BaseRefName string `json:"baseRefName"`
		State       string `json:"state"`
		URL         string `json:"url"`
	}
	if err := json.Unmarshal(out, &view); err != nil {
		return unknown("ghFailed", "gh pr view answered what is not JSON: "+err.Error(), err.Error())
	}
	// A closed one's branch name may have been taken again since.
	if view.State != "OPEN" {
		return pullRequest{}
	}
	repository := strings.TrimSuffix(view.URL, fmt.Sprintf("/pull/%d", view.Number))
	pr = pullRequest{number: view.Number, base: view.BaseRefName, repository: repositoryOf(repository)}
	pr.doubt = w.fetchBase(b, pr, hostOf(repository))
	return pr
}

// runGh runs the person's gh here, never asking them anything: what it
// answered, and what it said beside it.
func (w *Workspace) runGh(ctx context.Context, args ...string) (out []byte, said string, err error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Dir = w.Root
	cmd.Env = append(append(os.Environ(), w.env...), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err = cmd.Output()
	return out, strings.TrimSpace(stderr.String()), err
}

// fetchBase brings the pull request's base here as GitHub has it: where this
// branch left it is worked out in this clone, which without it, or with an
// old one, would show another branch's changes as this one's. Only that
// remote-tracking branch is moved, and the remote is left alone when GitHub
// says it is where it is here: a fetch may need the person's key. That it
// could not be is told.
func (w *Workspace) fetchBase(b *branches, pr pullRequest, host string) *Sentence {
	remote := b.remoteOf(pr.repository)
	if remote == "" {
		return nil // said by pullRequestBase
	}
	ref := remotes + remote + "/" + pr.base
	if here, ok := b.find(ref); ok {
		ctx, cancel := context.WithTimeout(context.Background(), prTimeout)
		defer cancel()
		tip, _, err := w.runGh(ctx, "api", "--hostname", host, "repos/"+pr.repository+"/git/ref/heads/"+pr.base, "--jq", ".object.sha")
		if err == nil && strings.TrimSpace(string(tip)) == here.commit {
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), fetchTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-C", w.Root, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", remote, "+"+heads+pr.base+":"+ref)
	// Nobody is there to answer a question.
	cmd.Env = append(append(os.Environ(), w.env...), "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=", "GCM_INTERACTIVE=never")
	if os.Getenv("GIT_SSH") == "" {
		ssh := cmp.Or(os.Getenv("GIT_SSH_COMMAND"), b.config["core.sshcommand"], "ssh")
		cmd.Env = append(cmd.Env, "GIT_SSH_COMMAND="+ssh+" -o BatchMode=yes")
	}
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return nil
	}
	why, _, _ := strings.Cut(strings.TrimSpace(stderr.String()), "\n")
	if ctx.Err() != nil {
		why = fmt.Sprintf("no answer in %s", fetchTimeout)
	}
	why = cmp.Or(why, err.Error())
	number := strconv.Itoa(pr.number)
	return sentence("prFetchFailed", fmt.Sprintf("the base of pull request #%s could not be fetched, so what this clone has of it may be old or missing: git fetch %s %s: %s", number, remote, pr.base, why), number, remote, pr.base, why)
}

// remoteURLs are the remotes' URLs, by the remote's name.
func (b *branches) remoteURLs() map[string]string {
	urls := map[string]string{}
	for key, value := range b.config {
		if name, ok := strings.CutPrefix(key, "remote."); ok {
			if name, ok := strings.CutSuffix(name, ".url"); ok {
				urls[name] = value
			}
		}
	}
	return urls
}

// onGitHub reports whether a remote's URL names GitHub (github.com, or a
// GitHub of a company's own by its usual host name).
func (b *branches) onGitHub() bool {
	for _, url := range b.remoteURLs() {
		if strings.Contains(strings.ToLower(url), "github") {
			return true
		}
	}
	return false
}

// pullRequestBase is the pull request's base in this clone: the branch of
// the remote that is the pull request's repository.
func (w *Workspace) pullRequestBase(b *branches, pr pullRequest) (string, *Sentence) {
	remote := b.remoteOf(pr.repository)
	number := strconv.Itoa(pr.number)
	if remote == "" {
		return "", sentence("prElsewhere", fmt.Sprintf("the base of pull request #%s is %s of %s, which is no remote of this clone", number, pr.base, pr.repository), number, pr.base, pr.repository)
	}
	ref := remotes + remote + "/" + pr.base
	if _, ok := b.find(ref); !ok {
		return "", sentence("prNotFetched", fmt.Sprintf("the base of pull request #%s, %s/%s, is not in this clone: git fetch %s %s", number, remote, pr.base, remote, pr.base), number, remote, pr.base)
	}
	return ref, nil
}

// remoteOf is the remote that is a repository (OWNER/NAME), "" when none is.
func (b *branches) remoteOf(repository string) string {
	remote := ""
	for name, url := range b.remoteURLs() {
		if strings.EqualFold(repositoryOf(url), repository) && (remote == "" || name < remote) {
			remote = name
		}
	}
	return remote
}

// hostOf is the host of a web URL.
func hostOf(web string) string {
	_, rest, _ := strings.Cut(web, "://")
	host, _, _ := strings.Cut(rest, "/")
	return host
}

// repositoryOf is OWNER/NAME of a repository's URL (https, ssh or scp's form).
func repositoryOf(url string) string {
	parts := strings.FieldsFunc(strings.TrimSuffix(strings.TrimSuffix(url, "/"), ".git"), func(r rune) bool { return r == '/' || r == ':' })
	if len(parts) < 2 {
		return ""
	}
	return strings.Join(parts[len(parts)-2:], "/")
}

// scopeBase is the base of the diff from X, a revision a scope names. A
// branch is one this branch was cut from, so the diff is from where this one
// left it, as --branch's is: from its tip, what it got since would be drawn
// as this branch undoing it. Any other revision (HEAD, a commit, a tag) is
// compared as it is.
func (w *Workspace) scopeBase(x string) (chosen, error) {
	b, err := w.readBranches()
	if err != nil {
		return chosen{}, err
	}
	name, ref, err := w.named(b, x)
	if err != nil {
		return chosen{}, err
	}
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	from, err := w.historyOf(b).departure(ref, name)
	return chosen{name: name, ref: ref, from: from, by: ByName}, err
}

// named is what x names: its name as git takes it, and the branch it is, as
// a ref ("" for a commit, a tag, HEAD). A branch only a remote has needs no
// remote's name.
func (w *Workspace) named(b *branches, x string) (name, ref string, err error) {
	full, err := w.refOf(x)
	if err != nil {
		var on []string
		for _, one := range b.all {
			if strings.HasPrefix(one.ref, remotes) && one.short() == x {
				on = append(on, one.ref)
			}
		}
		if len(on) == 0 {
			return "", "", sentence("noRevision", fmt.Sprintf("there is no branch, tag or commit %q in this repository: check its name, or git fetch it first", x), x)
		}
		// The default branch's remote first, else the first by name.
		full = on[0]
		if remote, _, ok := strings.Cut(strings.TrimPrefix(b.def, remotes), "/"); ok && slices.Contains(on, remotes+remote+"/"+x) {
			full = remotes + remote + "/" + x
		}
		return w.nameOf(full), full, nil
	}
	if _, ok := b.find(full); !ok || x == "HEAD" || x == "@" {
		return x, "", nil
	}
	return x, full, nil
}

// refOf is the full name of the ref x names, "" for a commit named
// otherwise, and an error when x names no commit.
func (w *Workspace) refOf(x string) (string, error) {
	if _, err := w.runGit(w.Root, "rev-parse", "--verify", "--quiet", "--end-of-options", x+"^{commit}"); err != nil {
		return "", err
	}
	full, err := w.runGit(w.Root, "rev-parse", "--symbolic-full-name", x)
	if err != nil {
		return "", nil
	}
	return strings.TrimSpace(string(full)), nil
}
