package workspace

import "strings"

// Revision is something a base can be chosen among: Name is as git takes it.
type Revision struct {
	Name string `json:"name"`
	// Kind is "branch", "remote" (a remote's branch), "tag" or "commit".
	Kind    string `json:"kind"`
	Commit  string `json:"commit"`
	Subject string `json:"subject"`
}

// revisionsKept is how many are answered: more are found by typing more.
const revisionsKept = 50

// Revisions are the branches and tags whose name has q in it, the newest
// first. A q that names a commit otherwise (a hash, HEAD~2) comes first.
func (w *Workspace) Revisions(q string) ([]Revision, error) {
	if !w.Git {
		return nil, w.notGit()
	}
	out, err := w.runGit(w.Root, "for-each-ref", "--sort=-creatordate",
		"--format=%(refname)%00%(refname:short)%00%(symref)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(*objecttype)%00%(subject)%00%(*subject)",
		heads, remotes, "refs/tags/")
	if err != nil {
		return nil, err
	}
	q = strings.TrimSpace(q)
	list, exact := []Revision{}, false
	for line := range strings.Lines(string(out)) {
		f := strings.Split(strings.TrimSuffix(line, "\n"), "\x00")
		if len(f) != 9 || f[2] != "" { // refs/remotes/origin/HEAD: a name for another
			continue
		}
		one := Revision{Name: f[1], Kind: "tag", Commit: f[3], Subject: f[7]}
		kind := f[5]
		if f[4] != "" { // an annotated tag: what it is on
			one.Commit, one.Subject, kind = f[4], f[8], f[6]
		}
		switch {
		case kind != "commit":
			continue
		case strings.HasPrefix(f[0], heads):
			one.Kind = "branch"
		case strings.HasPrefix(f[0], remotes):
			one.Kind = "remote"
		}
		exact = exact || one.Name == q
		if len(list) < revisionsKept && strings.Contains(strings.ToLower(one.Name), strings.ToLower(q)) {
			list = append(list, one)
		}
	}
	if q == "" || exact || strings.HasPrefix(q, "-") {
		return list, nil
	}
	if commit, err := w.runGit(w.Root, "rev-parse", "--verify", "--quiet", "--end-of-options", q+"^{commit}"); err == nil {
		said, err := w.runGit(w.Root, "log", "-1", "--format=%H%x00%s", strings.TrimSpace(string(commit)), "--")
		if err != nil {
			return nil, err
		}
		hash, subject, _ := strings.Cut(strings.TrimSpace(string(said)), "\x00")
		list = append([]Revision{{Name: q, Kind: "commit", Commit: hash, Subject: subject}}, list[:min(len(list), revisionsKept-1)]...)
	}
	return list, nil
}
