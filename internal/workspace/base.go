package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

// What a branch is compared with (`--branch`): the base of its open pull
// request when GitHub has one, else the branch it was cut from, read from
// history. Walking back from HEAD along its own line (first parents), the
// first commit another branch has is where this one left it, and the branch
// that has it is the nearest. See nearest for what is not counted and how a
// tie is decided. The default branch itself is compared with where it was
// last seen: the remote's, or itself in a repository with no remote.

// How a base was chosen (Base.By).
const (
	// ByPullRequest is the base of the branch's open pull request.
	ByPullRequest = "pullRequest"
	// ByNearest is the nearest branch in history.
	ByNearest = "nearest"
	// ByDefault is the default branch, HEAD being on it.
	ByDefault = "default"
	// ByName is the branch or revision the scope names.
	ByName = "name"
)

// chosen is a base branch and how it was found.
type chosen struct {
	name        string // as git takes it: origin/main, feature
	by          string
	pullRequest int
	tied        int    // how many more branches fit as well
	doubt       string // why a pull request's base could not be known or taken
}

// finder remembers a workspace's base while HEAD and the branches stay as
// they are (every request about files names its diff anew), and the pull
// request for prTTL. One finder is shared by every diff of a workspace.
type finder struct {
	mu      sync.Mutex
	key     string
	nearest chosen
	pr      map[string]pullRequest // by branch
}

// prTTL is how long GitHub's answer holds before it is asked again.
const prTTL = 5 * time.Minute

// prTimeout is how long GitHub may take to answer; then the nearest branch
// is taken, and said so.
const prTimeout = 5 * time.Second

// ForgetBase has the next --branch find its base anew, GitHub asked again:
// the person asked for the review to be read again.
func (w *Workspace) ForgetBase() {
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	w.bases.key, w.bases.pr = "", nil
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

// branches is HEAD and every branch, read in two git commands.
type branches struct {
	head    string // HEAD's commit
	current string // HEAD's branch as a ref; "" when detached
	all     []branch
	def     string // the default branch, as a ref; "" when there is none
}

func (w *Workspace) readBranches() (*branches, string, error) {
	head, err := w.runGit(w.Root, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")
	if err != nil {
		return nil, "", errors.New("the branch has no commit yet, so there is nothing to compare it with")
	}
	b := &branches{head: strings.TrimSpace(string(head))}
	if ref, err := w.runGit(w.Root, "symbolic-ref", "--quiet", "HEAD"); err == nil {
		b.current = strings.TrimSpace(string(ref))
	}
	out, err := w.runGit(w.Root, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)", heads, remotes)
	if err != nil {
		return nil, "", err
	}
	remoteHeads := map[string]string{}
	for line := range strings.Lines(string(out)) {
		f := strings.Split(strings.TrimSuffix(line, "\n"), "\x00")
		if len(f) != 4 {
			return nil, "", fmt.Errorf("unexpected git for-each-ref line %q", line)
		}
		if f[2] != "" { // refs/remotes/origin/HEAD: a name for another
			remoteHeads[f[0]] = f[2]
			continue
		}
		b.all = append(b.all, branch{ref: f[0], commit: f[1], upstream: f[3]})
	}
	b.def = b.defaultBranch(remoteHeads)
	return b, b.head + "\x00" + b.current + "\x00" + string(out), nil
}

func (b *branches) find(ref string) (branch, bool) {
	i := slices.IndexFunc(b.all, func(one branch) bool { return one.ref == ref })
	if i < 0 {
		return branch{}, false
	}
	return b.all[i], true
}

// defaultBranch is the default branch of the upstream or origin remote,
// else a local main or master.
func (b *branches) defaultBranch(remoteHeads map[string]string) string {
	var refs []string
	for _, remote := range []string{"upstream", "origin"} {
		prefix := remotes + remote + "/"
		refs = append(refs, remoteHeads[prefix+"HEAD"], prefix+"main", prefix+"master")
	}
	for _, ref := range append(refs, heads+"main", heads+"master") {
		if _, ok := b.find(ref); ok {
			return ref
		}
	}
	return ""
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

// baseBranch is what --branch compares with: see the top of this file.
func (w *Workspace) baseBranch() (chosen, error) {
	w.bases.mu.Lock()
	defer w.bases.mu.Unlock()
	b, key, err := w.readBranches()
	if err != nil {
		return chosen{}, err
	}
	var pr pullRequest
	if w.mayHavePullRequest(b) {
		name := shortName(b.current)
		held, ok := w.bases.pr[name]
		if !ok || time.Since(held.at) > prTTL {
			before := held
			held = w.askPullRequest()
			if held.doubt != "" && before.number != 0 {
				before.at = held.at // GitHub out of reach: what it said last holds
				held = before
			}
			if w.bases.pr == nil {
				w.bases.pr = map[string]pullRequest{}
			}
			w.bases.pr[name] = held
		}
		pr = held
	}
	if pr.number != 0 {
		ref, err := w.pullRequestBase(b, pr)
		if err == nil {
			return chosen{name: w.nameOf(ref), by: ByPullRequest, pullRequest: pr.number}, nil
		}
		pr.doubt = err.Error()
	}
	if b.current != "" && b.def != "" && shortName(b.current) == shortName(b.def) {
		return chosen{name: w.nameOf(b.def), by: ByDefault, doubt: pr.doubt}, nil
	}
	if key != w.bases.key {
		found, err := w.nearest(b)
		if err != nil {
			return chosen{}, err
		}
		w.bases.key, w.bases.nearest = key, found
	}
	found := w.bases.nearest
	found.doubt = pr.doubt
	return found, nil
}

// mayHavePullRequest is false for a branch that is nowhere but here: it was
// never pushed, nor fetched as a pull request's (gh pr checkout of a fork's
// follows refs/pull/N/head or the fork's URL, which no remote's branch
// stands for).
func (w *Workspace) mayHavePullRequest(b *branches) bool {
	if b.current == "" {
		return false
	}
	if len(b.copies()) > 0 {
		return true
	}
	if self, ok := b.find(b.current); !ok || self.upstream != "" {
		return false
	}
	_, err := w.runGit(w.Root, "config", "--get", "branch."+shortName(b.current)+".merge")
	return err == nil
}

// nearest is the branch HEAD's was cut from, by history: the one that has
// the first commit, back from HEAD along first parents, that any other
// branch has.
//
// Not counted: the branch itself and its pushed copies, and a branch that
// has HEAD, which was cut from this one later (or is this one under another
// name). The default branch and the branch this one is recorded as made from
// are counted even then, and so is every branch while this one has no commit
// of its own: then what has HEAD is its parent, or as good as it.
//
// Several branches can have that commit (every one cut from the same parent
// later has it, so the diff is the same whichever is named). Of these, the
// default branch and the recorded one go before the rest; then those that
// also have what was last merged from one of them; then the default, the
// recorded, the one whose tip is that commit, and the first by name.
func (w *Workspace) nearest(b *branches) (chosen, error) {
	recorded, empty := w.recordedParents(b)
	known := func(one branch) bool {
		return b.def != "" && one.short() == shortName(b.def) || slices.Contains(recorded, one.ref)
	}
	copies := b.copies()
	var others []branch
	for _, one := range b.all {
		if one.ref != b.current && !slices.Contains(copies, one.ref) {
			others = append(others, one)
		}
	}
	if !empty {
		later, err := w.having(b.head, others)
		if err != nil {
			return chosen{}, err
		}
		others = slices.DeleteFunc(others, func(one branch) bool { return slices.Contains(later, one) && !known(one) })
	}

	merged, fork, err := w.ownLine(b.head, others)
	if err != nil {
		return chosen{}, err
	}
	if fork == "" {
		return chosen{}, errors.New("could not find a base branch: no other branch shares history with this one; name the base to compare with (--merge-base BASE)")
	}
	near, err := w.having(fork, others)
	if err != nil {
		return chosen{}, err
	}
	if some := filter(near, known); len(some) > 0 {
		near = some
	}
	if len(near) > 1 && len(merged) > 0 {
		since, err := w.since(fork, near)
		if err != nil {
			return chosen{}, err
		}
		if i := slices.IndexFunc(merged, func(commit string) bool { return since[commit] }); i >= 0 {
			if near, err = w.having(merged[i], near); err != nil {
				return chosen{}, err
			}
		}
	}
	rank := func(one branch) int {
		switch {
		case one.ref == b.def:
			return 0
		case b.def != "" && one.short() == shortName(b.def):
			return 1
		case slices.Contains(recorded, one.ref):
			return 2
		case one.commit == fork:
			return 3
		}
		return 4
	}
	best := slices.MinFunc(near, func(x, y branch) int {
		if d := rank(x) - rank(y); d != 0 {
			return d
		}
		return strings.Compare(x.ref, y.ref)
	})
	// The same branch elsewhere (local, on a remote) is no other.
	names := map[string]bool{best.short(): true}
	for _, one := range near {
		names[one.short()] = true
	}
	return chosen{name: w.nameOf(best.ref), by: ByNearest, tied: len(names) - 1}, nil
}

func filter(all []branch, keep func(branch) bool) []branch {
	return slices.DeleteFunc(slices.Clone(all), func(one branch) bool { return !keep(one) })
}

// ownLine walks back from head along first parents through the commits none
// of others has: fork is the first one some has ("" when none is), and
// merged what was merged on the way, the newest first.
func (w *Workspace) ownLine(head string, others []branch) (merged []string, fork string, err error) {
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
	for line := range strings.Lines(string(out)) {
		f := strings.Fields(line)
		if f[0] != fork {
			return nil, "", fmt.Errorf("git rev-list --first-parent left HEAD's line at %s", f[0])
		}
		if len(f) == 1 {
			return nil, "", nil // the first commit of a history of its own
		}
		fork = f[1]
		merged = append(merged, f[2:]...)
	}
	return merged, fork, nil
}

// having are those of all that have commit in their history: one walk of
// what they have and commit does not.
func (w *Workspace) having(commit string, all []branch) ([]branch, error) {
	if len(all) == 0 {
		return nil, nil
	}
	var in strings.Builder
	fmt.Fprintf(&in, "^%s\n", commit)
	for _, one := range all {
		fmt.Fprintln(&in, one.commit)
	}
	out, err := w.gitWithInput(in.String(), "rev-list", "--topo-order", "--parents", "--stdin")
	if err != nil {
		return nil, err
	}
	has := map[string]bool{commit: true}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	for _, line := range slices.Backward(lines) { // parents before children
		f := strings.Fields(line)
		if len(f) > 1 && slices.ContainsFunc(f[1:], func(parent string) bool { return has[parent] }) {
			has[f[0]] = true
		}
	}
	return filter(all, func(one branch) bool { return has[one.commit] }), nil
}

// since are the commits any of all has and commit does not.
func (w *Workspace) since(commit string, all []branch) (map[string]bool, error) {
	var in strings.Builder
	fmt.Fprintf(&in, "^%s\n", commit)
	for _, one := range all {
		fmt.Fprintln(&in, one.commit)
	}
	out, err := w.gitWithInput(in.String(), "rev-list", "--stdin")
	if err != nil {
		return nil, err
	}
	since := map[string]bool{}
	for _, one := range strings.Fields(string(out)) {
		since[one] = true
	}
	return since, nil
}

// recordedParents are the branches the current one was made from, as its
// configuration (gh's and VS Code's key for a branch's base, its upstream)
// and its reflog say. empty is that it has no commit of its own: it is where
// it was made, and not from a pushed copy of itself.
func (w *Workspace) recordedParents(b *branches) (parents []string, empty bool) {
	if b.current == "" {
		return nil, false
	}
	name := shortName(b.current)
	var said []string
	for _, key := range []string{"gh-merge-base", "vscode-merge-base"} {
		if out, err := w.runGit(w.Root, "config", "--get", "branch."+name+"."+key); err == nil {
			said = append(said, strings.TrimSpace(string(out)))
		}
	}
	if self, ok := b.find(b.current); ok && self.upstream != "" {
		said = append(said, self.upstream)
	}
	const made, moving = "branch: Created from ", "checkout: moving from "
	at, from := w.firstLogged(b.current, made, "")
	fromCopy := false
	if from == "HEAD" {
		// Made where HEAD was: on the branch HEAD first left for this one.
		_, from = w.firstLogged("HEAD", moving, " to "+name)
	}
	copies := b.copies()
	for i, one := range append(said, from) {
		if one == "" {
			continue
		}
		var refs []string
		for _, ref := range []string{one, heads + one, remotes + one} {
			if _, ok := b.find(ref); ok {
				refs = append(refs, ref)
			}
		}
		if len(refs) == 0 { // a remote's branch, by its name alone (gh's)
			for _, other := range b.all {
				if other.short() == one {
					refs = append(refs, other.ref)
				}
			}
		}
		for _, ref := range refs {
			switch {
			case ref == b.current:
			case slices.Contains(copies, ref):
				fromCopy = fromCopy || i == len(said)
			case !slices.Contains(parents, ref):
				parents = append(parents, ref)
			}
		}
	}
	return parents, at == b.head && !fromCopy
}

// firstLogged is the oldest entry of ref's reflog that starts with prefix
// and ends with suffix: its commit, and what it says between the two. ""
// when there is none, or no reflog.
func (w *Workspace) firstLogged(ref, prefix, suffix string) (commit, said string) {
	out, err := w.runGit(w.Root, "reflog", "show", "--format=%H %gs", ref, "--")
	if err != nil {
		return "", ""
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	for _, line := range slices.Backward(lines) {
		commit, entry, _ := strings.Cut(line, " ")
		if rest, ok := strings.CutPrefix(entry, prefix); ok && strings.HasSuffix(rest, suffix) {
			return commit, strings.TrimSuffix(rest, suffix)
		}
	}
	return "", ""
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
	base       string // the base's branch name
	repository string // the base's repository, OWNER/NAME
	doubt      string // why GitHub could not say
	at         time.Time
}

// askPullRequest asks GitHub, with the person's gh, for the open pull
// request of the current branch. In a repository of GitHub's, that it could
// not say is told (doubt).
func (w *Workspace) askPullRequest() (pr pullRequest) {
	pr.at = time.Now()
	defer func() {
		if !w.onGitHub() {
			pr.doubt = "" // nothing to ask it for
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), prTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "pr", "view", "--json", "number,baseRefName,state,url")
	cmd.Dir = w.Root
	cmd.Env = append(append(os.Environ(), w.env...), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	said := strings.TrimSpace(stderr.String())
	switch {
	case ctx.Err() != nil:
		pr.doubt = fmt.Sprintf("gh pr view did not answer in %s", prTimeout)
		return pr
	case errors.Is(err, exec.ErrNotFound):
		pr.doubt = "gh is not installed (or not on PATH)"
		return pr
	case err != nil:
		if !strings.Contains(said, "no pull requests found") {
			first, _, _ := strings.Cut(said, "\n")
			pr.doubt = "gh pr view: " + first
			if first == "" {
				pr.doubt = "gh pr view: " + err.Error()
			}
		}
		return pr
	}
	var view struct {
		Number      int    `json:"number"`
		BaseRefName string `json:"baseRefName"`
		State       string `json:"state"`
		URL         string `json:"url"`
	}
	if err := json.Unmarshal(out, &view); err != nil {
		pr.doubt = "gh pr view answered what is not JSON: " + err.Error()
		return pr
	}
	// A closed one's branch name may have been taken again since.
	if view.State == "OPEN" {
		pr.number, pr.base = view.Number, view.BaseRefName
		pr.repository = repositoryOf(strings.TrimSuffix(view.URL, fmt.Sprintf("/pull/%d", view.Number)))
	}
	return pr
}

// onGitHub reports whether a remote's URL names GitHub (github.com, or a
// GitHub of a company's own by its usual host name).
func (w *Workspace) onGitHub() bool {
	out, err := w.runGit(w.Root, "config", "--get-regexp", `^remote\..*\.url$`)
	return err == nil && strings.Contains(strings.ToLower(string(out)), "github")
}

// pullRequestBase is the pull request's base in this clone: the branch of
// the remote that is the pull request's repository.
func (w *Workspace) pullRequestBase(b *branches, pr pullRequest) (string, error) {
	out, err := w.runGit(w.Root, "config", "--get-regexp", `^remote\..*\.url$`)
	if err != nil {
		return "", err
	}
	remote := ""
	for line := range strings.Lines(string(out)) {
		key, url, _ := strings.Cut(strings.TrimSpace(line), " ")
		if strings.EqualFold(repositoryOf(url), pr.repository) {
			remote = strings.TrimSuffix(strings.TrimPrefix(key, "remote."), ".url")
			break
		}
	}
	if remote == "" {
		return "", fmt.Errorf("the base of pull request #%d is %s of %s, which is no remote of this clone", pr.number, pr.base, pr.repository)
	}
	ref := remotes + remote + "/" + pr.base
	if _, ok := b.find(ref); !ok {
		return "", fmt.Errorf("the base of pull request #%d, %s/%s, is not in this clone: git fetch %s %s", pr.number, remote, pr.base, remote, pr.base)
	}
	return ref, nil
}

// repositoryOf is OWNER/NAME of a repository's URL (https, ssh or scp's form).
func repositoryOf(url string) string {
	parts := strings.FieldsFunc(strings.TrimSuffix(strings.TrimSuffix(url, "/"), ".git"), func(r rune) bool { return r == '/' || r == ':' })
	if len(parts) < 2 {
		return ""
	}
	return strings.Join(parts[len(parts)-2:], "/")
}

// scopeRevision is the diff from X, a revision a scope names. A branch is
// the one this branch was cut from, so the diff is from where this one left
// it, as --branch's is: from its tip, what it got since would be drawn as
// this branch undoing it. Any other revision (HEAD, a commit, a tag) is
// compared as it is, unless mergeBase asks for the merge base. A branch only
// a remote has needs no remote's name.
func (w *Workspace) scopeRevision(x string, mergeBase bool) ([]string, error) {
	full, err := w.refOf(x)
	if err != nil {
		b, _, readErr := w.readBranches()
		if readErr != nil {
			return nil, readErr
		}
		var on []string
		for _, one := range b.all {
			if strings.HasPrefix(one.ref, remotes) && one.short() == x {
				on = append(on, one.ref)
			}
		}
		if len(on) == 0 {
			return nil, fmt.Errorf("there is no branch, tag or commit %q in this repository: check its name, or git fetch it first", x)
		}
		// The default branch's remote first, else the first by name.
		full = on[0]
		if remote, _, ok := strings.Cut(strings.TrimPrefix(b.def, remotes), "/"); ok && slices.Contains(on, remotes+remote+"/"+x) {
			full = remotes + remote + "/" + x
		}
		x = w.nameOf(full)
	}
	isBranch := x != "HEAD" && x != "@" && (strings.HasPrefix(full, heads) || strings.HasPrefix(full, remotes))
	if mergeBase || isBranch {
		return []string{"--merge-base", x}, nil
	}
	return []string{x}, nil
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
