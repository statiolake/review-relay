package server

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/statiolake/review-relay/internal/review"
	"github.com/statiolake/review-relay/internal/workspace"
)

// Where the lines a comment is on are now. A thread of the review and a
// comment a front-end keeps itself (POST /v1/locate) are found by the same
// rule, review.Anchor's. What is found is answered and never written: text
// that comes back finds its comment again.

// places are the work tree's files as one request reads them, each once.
type places struct {
	ws    *workspace.Workspace
	files map[string]file
}

type file struct {
	lines []string
	id    string // the content's; "" when it cannot be read as text
	gone  bool
}

func (s *Server) places() *places { return &places{ws: s.ws, files: map[string]file{}} }

func (p *places) file(path string) file {
	if held, ok := p.files[path]; ok {
		return held
	}
	var f file
	lines, notice, err := p.ws.ReadLines(path)
	if err == nil && notice == "" {
		sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
		f = file{lines: lines, id: hex.EncodeToString(sum[:8])}
	}
	f.gone = notice == workspace.MissingNotice
	p.files[path] = f
	return f
}

// anchor is what the lines at loc say: text when the writer gives it, else
// the file's. It is nil when neither has them.
func (p *places) anchor(loc review.Location, text []string) (*review.Anchor, error) {
	start, end, err := loc.Normalize()
	if err != nil {
		return nil, err
	}
	if text != nil && len(text) != end-start+1 {
		return nil, badRequest(fmt.Errorf("text has %d lines, and line to endLine is %d: give each line of the range as one string", len(text), end-start+1))
	}
	f := p.file(loc.Path)
	a := review.AnchorOf(f.lines, start, end)
	if text != nil && (a == nil || !slices.Equal(a.Text, text)) {
		a = &review.Anchor{Text: text}
	}
	if a != nil {
		a.File = f.id
	}
	return a, nil
}

// located is a comment as it is answered: at the lines as they are now, with
// what the thread's lines said (Text, on the root). Outdated, on the root
// too, is that they are gone; the location is then the one last given.
type located struct {
	review.Comment
	Text     []string `json:"text,omitempty"`
	Outdated bool     `json:"outdated,omitempty"`
}

// of is where a thread's root is.
func (p *places) of(root review.Comment) located {
	at := located{Comment: root}
	at.Anchor = nil
	if root.Anchor == nil {
		return at
	}
	at.Text = root.Anchor.Text
	f := p.file(root.Path)
	switch {
	case f.gone:
		at.Outdated = true
	case f.id == "" || f.id == root.Anchor.File: // not to be known, or as it was
	default:
		start, found := root.Anchor.Find(f.lines, root.Line)
		if !found {
			at.Outdated = true
			break
		}
		at.Line, at.EndLine = start, start+root.EndLine-root.Line
	}
	return at
}

// with is c, of the thread whose root is l.
func (l located) with(c review.Comment) located {
	if c.ParentID == "" {
		return l
	}
	c.Line, c.EndLine = l.Line, l.EndLine
	return located{Comment: c}
}

func (l located) isAt(loc review.Location) bool {
	start, end, err := loc.Normalize()
	return err == nil && loc.Path == l.Path && start == l.Line && end == l.EndLine
}

// answer is the response with one comment.
func (s *Server) answer(status int, c review.Comment) (int, any, error) {
	root, err := s.store.Root(c.ID)
	if err != nil {
		return 0, nil, err
	}
	return status, map[string]any{"comment": s.places().of(root).with(c)}, nil
}

// quoted is a comment a front-end keeps itself: on lines Start to End
// (one-based, as a view numbers them) of the diff's Side, which it quotes as
// a diff (each line after " ", "+" or "-").
type quoted struct {
	ID     string   `json:"id"`
	Path   string   `json:"path"`
	Side   string   `json:"side"` // "new" or "old"
	Start  int      `json:"start"`
	End    int      `json:"end"`
	Quote  string   `json:"quote"`
	Before []string `json:"before"`
	After  []string `json:"after"`
}

// anchor is the quote's lines on its side.
func (q quoted) anchor() review.Anchor {
	other := "-"
	if q.Side == "old" {
		other = "+"
	}
	a := review.Anchor{Before: q.Before, After: q.After}
	for _, line := range strings.Split(q.Quote, "\n") {
		if line != "" && !strings.HasPrefix(line, other) {
			a.Text = append(a.Text, line[1:])
		}
	}
	return a
}

type place struct {
	ID       string `json:"id"`
	Start    int    `json:"start"`
	End      int    `json:"end"`
	Outdated bool   `json:"outdated,omitempty"`
}

// locate answers where the lines of {comments} are in the diff now, in the
// order given.
func (s *Server) locate(r *http.Request) (int, any, error) {
	var input struct {
		Comments []quoted `json:"comments"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	byPath := map[string][]int{}
	var paths []string
	for i, q := range input.Comments {
		if err := review.ValidatePath(q.Path); err != nil {
			return 0, nil, err
		}
		if q.Side != "new" && q.Side != "old" {
			return 0, nil, badRequest(fmt.Errorf(`side is %q: it must be "new" or "old"`, q.Side))
		}
		if byPath[q.Path] == nil {
			paths = append(paths, q.Path)
		}
		byPath[q.Path] = append(byPath[q.Path], i)
	}
	draw, err := s.drawer(r, paths)
	if err != nil {
		return 0, nil, err
	}
	found := make([]place, len(input.Comments))
	errs := make([]error, len(paths))
	slots := make(chan struct{}, 8)
	var wait sync.WaitGroup
	for n, path := range paths {
		wait.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			v, err := draw(path)
			if err != nil {
				errs[n] = err
				return
			}
			sides := map[string][]string{}
			for _, l := range v.Lines {
				if l.New > 0 {
					sides["new"] = append(sides["new"], l.Text)
				}
				if l.Old > 0 {
					sides["old"] = append(sides["old"], l.Text)
				}
			}
			// Not shown as text (binary, too large): what became of it is not known.
			unknown := len(v.Lines) == 0 && v.Notice != "" && v.Notice != workspace.MissingNotice
			for _, i := range byPath[path] {
				q := input.Comments[i]
				found[i] = place{ID: q.ID, Start: q.Start, End: q.End}
				a := q.anchor()
				if unknown || len(a.Text) == 0 {
					continue
				}
				if at, ok := a.Find(sides[q.Side], q.Start-1); ok {
					found[i].Start, found[i].End = at+1, at+len(a.Text)
				} else {
					found[i].Outdated = true
				}
			}
		})
	}
	wait.Wait()
	for _, err := range errs {
		if err != nil {
			return 0, nil, err
		}
	}
	return http.StatusOK, map[string]any{"comments": found}, nil
}

// drawer draws paths' whole diffs: each as the listing r names has it, and
// the diff is read once for those it has not.
func (s *Server) drawer(r *http.Request, paths []string) (func(path string) (workspace.View, error), error) {
	type drawn struct {
		diff  *workspace.Workspace
		entry workspace.Entry
	}
	known := map[string]drawn{}
	for _, p := range paths {
		if d, entries, ok := s.listed(r, p); ok {
			known[p] = drawn{d, entries[0]}
		}
	}
	d := s.ws
	if len(known) < len(paths) {
		var err error
		if d, err = s.diff(r); err != nil {
			return nil, err
		}
		if d.DiffMode() {
			entries, err := d.Files()
			if err != nil {
				return nil, err
			}
			for _, e := range entries {
				if _, ok := known[e.Path]; !ok {
					known[e.Path] = drawn{d, e}
				}
			}
		}
	}
	return func(path string) (workspace.View, error) {
		if one, ok := known[path]; ok {
			return one.diff.EntryView(one.entry)
		}
		return d.PlainView(path)
	}, nil
}
