package workspace

import (
	"fmt"
	"strings"
)

// Sentence is what a person is told when something cannot be done or known,
// complete on its own: in English (Text), and, for a front-end that speaks
// another language, as what it is (Code) and what it names (Values).
type Sentence struct {
	Code   string   `json:"code"`
	Values []string `json:"values,omitempty"`
	Text   string   `json:"text"`
}

func (s *Sentence) Error() string { return s.Text }

func sentence(code, text string, values ...string) *Sentence {
	return &Sentence{Code: code, Values: values, Text: text}
}

func (w *Workspace) notGit() error {
	return sentence("notGit", fmt.Sprintf("diff mode needs a git repository, but %s is not inside one", w.Root), w.Root)
}

// noShared is that HEAD shares no history with what it is to be compared
// with (base; "" for any other branch): in a shallow clone, because the
// history is cut.
func (w *Workspace) noShared(base string) error {
	if out, err := w.runGit(w.Root, "rev-parse", "--is-shallow-repository"); err == nil && strings.TrimSpace(string(out)) == "true" {
		return sentence("shallow", "this clone is shallow, so where the branch was cut is not in it: git fetch --unshallow (and git fetch the branch to compare with), then read the review again")
	}
	if base == "" {
		return sentence("noBase", "could not find a base branch: no other branch shares history with this one; name the base to compare with (--merge-base BASE)")
	}
	return sentence("noShared", fmt.Sprintf("%s shares no history with this branch; name another base to compare with (--merge-base BASE)", base), base)
}
