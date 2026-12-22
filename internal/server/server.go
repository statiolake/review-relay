// Package server is a review's loopback HTTP server: one API under /v1/ for
// every client — the front-ends (the viewer's page through its window's
// proxy, the editors and DevHub through `review-relay attach`) and agents
// (through the CLI). One server serves a workspace root: its comment
// threads, and any diff of it a client asks for, with that diff's reviewed
// marks. It serves no page.
package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/statiolake/review-relay/internal/review"
	"github.com/statiolake/review-relay/internal/workspace"
)

const maxRequestBytes = 2 << 20

// Server wires a workspace root, its review store, its diffs' reviewed marks
// and the viewer preferences to HTTP. Construct it with New, then call
// Listen.
type Server struct {
	ws       *workspace.Workspace // the root, in file mode; WithDiff per request
	store    *review.Store
	prefs    *Prefs
	marksDir string // each diff's marks in a directory of their own here
	cliPath  string

	addr string       // host:port once listening
	http *http.Server // set by Listen

	mu      sync.Mutex
	clients map[chan event]struct{}

	marksMu sync.Mutex
	marks   map[string]*Marks // by workspace.DiffKey

	listingsMu sync.Mutex
	listings   []*listing // the newest first
}

// listing is the diff's files as they were answered once (GET /v1/files),
// kept so that a front-end can ask about a file of it by the listing's id: a
// file that is still as listed is drawn and marked without git listing the
// whole diff again. Its id is its content's, so a diff that has not changed
// keeps it.
type listing struct {
	id    string
	diff  *workspace.Workspace // pinned to the base it was listed against
	files map[string]workspace.Entry
}

// listingsKept is enough for the diffs a few front-ends show at once.
const listingsKept = 16

type event struct {
	name string
	data any
}

// New creates the server of ws's root (ws's own diff is ignored: each
// request names its diff). Each diff's marks are kept under marksDir
// (MarksDir). cliPath is the executable agents should run.
func New(ws *workspace.Workspace, store *review.Store, prefs *Prefs, marksDir, cliPath string) *Server {
	ws, err := ws.WithDiff(nil)
	if err != nil {
		panic(err) // file mode runs no git
	}
	s := &Server{ws: ws, store: store, prefs: prefs, marksDir: marksDir, cliPath: cliPath,
		clients: map[chan event]struct{}{}, marks: map[string]*Marks{}}
	// GitHub's answer changes the base of --branch: every client reads again.
	ws.AskInBackground(func() { s.broadcast(event{name: "state", data: struct{}{}}) })
	store.Subscribe(func() { s.broadcast(event{name: "state", data: struct{}{}}) })
	return s
}

// Listen binds a random loopback port and returns the endpoint URL and a
// function that serves until the listener fails.
func (s *Server) Listen() (endpoint string, serve func() error, err error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	s.addr = ln.Addr().String()
	s.http = &http.Server{Handler: s.Handler()}
	return "http://" + s.addr, func() error { return s.http.Serve(ln) }, nil
}

// Close stops serving and drops every connection, event streams included;
// serve then returns http.ErrServerClosed.
func (s *Server) Close() error {
	if s.http == nil {
		return nil
	}
	return s.http.Close()
}

// Endpoint is the base URL; valid after Listen.
func (s *Server) Endpoint() string { return "http://" + s.addr }

// Handler routes every request. Tests may call it after setting the address
// with SetAddr instead of Listen.
//
// The endpoints about files take the diff from the query: scope=<JSON array>
// (a front-end's scope, workspace.WithScope: ["--branch"], ["HEAD"], ["X"],
// ["--merge-base","X"]), or args=<JSON array> (any `git diff` arguments, the
// viewer's; null is file mode); with neither, file mode.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handle(func(*http.Request) (int, any, error) {
		return http.StatusOK, map[string]any{"ok": true, "version": 3, "root": s.ws.Root}, nil
	}))
	mux.HandleFunc("GET /v1/session", s.handle(s.session))

	mux.HandleFunc("GET /v1/comments", s.handle(s.listComments))
	mux.HandleFunc("POST /v1/comments", s.handle(s.addComment))
	mux.HandleFunc("DELETE /v1/comments", s.handle(s.clearComments))
	mux.HandleFunc("POST /v1/comments/{id}/replies", s.handle(s.replyComment))
	mux.HandleFunc("PATCH /v1/comments/{id}", s.handle(s.updateComment))
	mux.HandleFunc("PUT /v1/comments/{id}/resolved", s.handle(s.resolveComment))
	mux.HandleFunc("PUT /v1/comments/{id}/location", s.handle(s.moveComment))
	mux.HandleFunc("DELETE /v1/comments/{id}", s.handle(s.removeComment))
	mux.HandleFunc("POST /v1/import", s.handle(s.importComments))
	mux.HandleFunc("PUT /v1/overall", s.handle(s.setOverall))
	mux.HandleFunc("DELETE /v1/review", s.handle(s.announced(s.clearReview)))
	mux.HandleFunc("POST /v1/navigate", s.handle(s.navigate))

	mux.HandleFunc("GET /v1/files", s.handle(s.files))
	mux.HandleFunc("GET /v1/view", s.handle(s.view))
	mux.HandleFunc("POST /v1/locate", s.handle(s.locate))
	mux.HandleFunc("GET /v1/revisions", s.handle(s.revisions))
	mux.HandleFunc("PUT /v1/base", s.handle(s.announced(s.chooseBase)))
	mux.HandleFunc("PUT /v1/reviewed", s.handle(s.announced(s.setReviewed)))
	mux.HandleFunc("DELETE /v1/reviewed", s.handle(s.announced(s.clearReviewed)))
	mux.HandleFunc("POST /v1/reviewed/import", s.handle(s.announced(s.importReviewed)))
	mux.HandleFunc("PUT /v1/layout", s.handle(s.setLayout))

	mux.HandleFunc("GET /v1/instructions", s.handle(s.instructions))
	mux.HandleFunc("GET /v1/events", s.events)
	return s.guard(mux)
}

// SetAddr fixes the host:port the guard accepts, for tests using Handler.
func (s *Server) SetAddr(addr string) { s.addr = addr }

// guard only lets through requests addressed to this server by name (which
// defeats DNS rebinding) and not from a browser page: no page is served
// here (the viewer's page talks to its window's proxy), so any Origin is
// foreign.
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != s.addr {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Unexpected Host header."})
			return
		}
		if r.Header.Get("Origin") != "" {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Browser-origin requests are not allowed."})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// httpError carries a status code for an error the client caused.
type httpError struct {
	status int
	err    error
}

func (e httpError) Error() string { return e.err.Error() }
func (e httpError) Unwrap() error { return e.err }

func badRequest(err error) error { return httpError{http.StatusBadRequest, err} }

// handle adapts a handler returning (status, value, error) and is the single
// place errors become responses: httpError keeps its status, model validation
// errors are 400, ErrNotFound is 404, and anything else is a 500.
func (s *Server) handle(fn func(*http.Request) (int, any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		status, value, err := fn(r)
		if err != nil {
			var he httpError
			var ve *review.ValidationError
			switch {
			case errors.As(err, &he):
				status = he.status
			case errors.As(err, &ve):
				status = http.StatusBadRequest
			case errors.Is(err, review.ErrNotFound):
				status = http.StatusNotFound
			default:
				status = http.StatusInternalServerError
			}
			answer := map[string]any{"error": err.Error()}
			if said := (*workspace.Sentence)(nil); errors.As(err, &said) {
				answer["sentence"] = said
			}
			value = answer
		}
		writeJSON(w, status, value)
	}
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(value) // a failed write only means the client went away
}

func readJSON(r *http.Request, into any) error {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		return httpError{http.StatusUnsupportedMediaType, errors.New("Content-Type must be application/json")}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBytes+1))
	if err != nil {
		return err
	}
	if len(body) > maxRequestBytes {
		return badRequest(errors.New("request body is too large"))
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return badRequest(fmt.Errorf("invalid JSON: %w", err))
	}
	return nil
}

// listComments returns the state, optionally narrowed to one path and to
// threads that are (?resolved=true) or are not (?resolved=false) resolved.
func (s *Server) listComments(r *http.Request) (int, any, error) {
	state := s.store.Snapshot()
	query := r.URL.Query()
	p := query.Get("path")
	var wantResolved *bool
	switch v := query.Get("resolved"); v {
	case "":
	case "true", "false":
		b := v == "true"
		wantResolved = &b
	default:
		return 0, nil, badRequest(errors.New(`resolved must be "true" or "false"`))
	}
	resolved := map[string]bool{}
	for _, c := range state.Comments {
		if c.ParentID == "" {
			resolved[c.ID] = c.Resolved
		}
	}
	filtered := []located{}
	places := s.places()
	at := map[string]located{} // the roots
	for _, c := range state.Comments {
		if c.ParentID == "" {
			at[c.ID] = places.of(c)
		}
	}
	for _, c := range state.Comments {
		root := c.ID
		if c.ParentID != "" {
			root = c.ParentID
		}
		if (p == "" || c.Path == p) && (wantResolved == nil || resolved[root] == *wantResolved) {
			filtered = append(filtered, at[root].with(c))
		}
	}
	return http.StatusOK, map[string]any{"comments": filtered, "overall": state.Overall}, nil
}

func (s *Server) addComment(r *http.Request) (int, any, error) {
	var input review.CommentInput
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	var err error
	if input.Anchor, err = s.places().anchor(input.Location, input.Text); err != nil {
		return 0, nil, err
	}
	c, err := s.store.Add(input)
	if err != nil {
		return 0, nil, err
	}
	return s.answer(http.StatusCreated, c)
}

func (s *Server) replyComment(r *http.Request) (int, any, error) {
	var input review.CommentInput
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	root, err := s.store.Root(r.PathValue("id"))
	if err != nil {
		return 0, nil, err
	}
	places := s.places()
	if places.of(root).isAt(input.Location) {
		input.Anchor = root.Anchor // said of the same lines, gone or not
	} else if input.Anchor, err = places.anchor(input.Location, input.Text); err != nil {
		return 0, nil, err
	}
	c, err := s.store.Reply(root.ID, input)
	if err != nil {
		return 0, nil, err
	}
	return s.answer(http.StatusCreated, c)
}

func (s *Server) updateComment(r *http.Request) (int, any, error) {
	var input struct {
		Body string `json:"body"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	c, err := s.store.Update(r.PathValue("id"), input.Body)
	if err != nil {
		return 0, nil, err
	}
	return s.answer(http.StatusOK, c)
}

func (s *Server) resolveComment(r *http.Request) (int, any, error) {
	var input struct {
		Resolved *bool `json:"resolved"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	if input.Resolved == nil {
		return 0, nil, badRequest(errors.New("resolved is required"))
	}
	root, err := s.store.SetResolved(r.PathValue("id"), *input.Resolved)
	if err != nil {
		return 0, nil, err
	}
	return s.answer(http.StatusOK, root)
}

// moveComment puts a thread at a new location without replying: an editor
// reports where its lines went after an edit.
func (s *Server) moveComment(r *http.Request) (int, any, error) {
	var input review.Location
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	root, err := s.store.Root(r.PathValue("id"))
	if err != nil {
		return 0, nil, err
	}
	places := s.places()
	anchor := root.Anchor
	// Lines that are gone stay gone, wherever the place they had moves.
	if anchor != nil && !places.of(root).Outdated {
		held := *anchor
		held.File = places.file(input.Path).id
		anchor = &held
	}
	if root, err = s.store.Move(root.ID, input, anchor); err != nil {
		return 0, nil, err
	}
	return s.answer(http.StatusOK, root)
}

// importComments adds comments exported from another store (the VS Code
// extension's workspace state, from before it had this core), ids kept.
func (s *Server) importComments(r *http.Request) (int, any, error) {
	var input struct {
		Comments []review.Comment `json:"comments"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	added, err := s.store.Import(input.Comments)
	if err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{"imported": added}, nil
}

func (s *Server) removeComment(r *http.Request) (int, any, error) {
	remaining, err := s.store.Remove(r.PathValue("id"))
	if err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{"removed": true, "remainingComments": remaining}, nil
}

func (s *Server) clearComments(*http.Request) (int, any, error) {
	removed, err := s.store.Clear()
	if err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{"removed": removed, "remainingComments": 0}, nil
}

// navigateTarget is where a front-end goes.
type navigateTarget struct {
	Path      string `json:"path"`
	Line      int    `json:"line"`
	EndLine   int    `json:"endLine"`
	CommentID string `json:"commentId,omitempty"`
}

func (s *Server) navigate(r *http.Request) (int, any, error) {
	var input struct {
		CommentID string `json:"commentId,omitempty"`
		review.Location
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	var target navigateTarget
	if input.CommentID != "" {
		if input.Path != "" || input.Line != 0 || input.EndLine != nil {
			return 0, nil, badRequest(errors.New("give either commentId or path and line, not both"))
		}
		root, err := s.store.Root(input.CommentID)
		if err != nil {
			return 0, nil, err
		}
		at := s.places().of(root)
		target = navigateTarget{Path: at.Path, Line: at.Line, EndLine: at.EndLine, CommentID: input.CommentID}
	} else {
		line, end, err := input.Normalize()
		if err != nil {
			return 0, nil, err
		}
		target = navigateTarget{Path: input.Path, Line: line, EndLine: end}
	}
	lines, notice, err := s.ws.ReadLines(target.Path)
	if err != nil {
		return 0, nil, badRequest(err)
	}
	if notice != "" {
		return 0, nil, badRequest(fmt.Errorf("%s: %s", target.Path, notice))
	}
	if target.EndLine >= len(lines) {
		return 0, nil, badRequest(fmt.Errorf("navigation range is outside the file (%d lines)", len(lines)))
	}
	if !s.broadcast(event{name: "navigate", data: target}) {
		return 0, nil, httpError{http.StatusServiceUnavailable, errors.New("no viewer window or editor is connected to this review")}
	}
	return http.StatusOK, map[string]any{"navigated": target}, nil
}

// diff is the workspace showing the diff r names (see Handler).
func (s *Server) diff(r *http.Request) (*workspace.Workspace, error) {
	query := r.URL.Query()
	scope, hasScope := query["scope"]
	args, hasArgs := query["args"]
	var list []string
	switch {
	case hasScope && hasArgs:
		return nil, badRequest(errors.New("give scope or args, not both"))
	case hasScope:
		if json.Unmarshal([]byte(scope[0]), &list) != nil || list == nil {
			return nil, badRequest(errors.New(`scope must be a JSON array of strings, e.g. ["--branch"]`))
		}
		d, err := s.ws.WithScope(list)
		if err != nil {
			return nil, badRequest(err)
		}
		return d, nil
	case hasArgs:
		if json.Unmarshal([]byte(args[0]), &list) != nil {
			return nil, badRequest(errors.New("args must be a JSON array of strings, or null for file mode"))
		}
	default:
		return s.ws, nil
	}
	d, err := s.ws.WithDiff(list)
	if err != nil {
		return nil, badRequest(err)
	}
	return d, nil
}

// MarksDir is where the marks of the diff with key (workspace.DiffKey) are
// kept, under a server's marksDir.
func MarksDir(marksDir, key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(marksDir, hex.EncodeToString(sum[:8]))
}

// marksOf opens d's diff's marks, once.
func (s *Server) marksOf(d *workspace.Workspace) (*Marks, error) {
	s.marksMu.Lock()
	defer s.marksMu.Unlock()
	key := d.Key()
	if m, ok := s.marks[key]; ok {
		return m, nil
	}
	m, err := OpenMarks(MarksDir(s.marksDir, key))
	if err != nil {
		return nil, fmt.Errorf("%w\nmove the file away to forget this diff's reviewed marks", err)
	}
	s.marks[key] = m
	return m, nil
}

// session describes the review, and the diff the query names.
func (s *Server) session(r *http.Request) (int, any, error) {
	d, err := s.diff(r)
	if err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{
		"root":     s.ws.Root,
		"diff":     d.DiffMode(),
		"diffArgs": d.DiffArgs,
		"layout":   s.prefs.Layout(),
	}, nil
}

// fileEntry is a file of the list with its reviewed mark read against now:
// "viewed" (its content is the one marked), "changed" (it changed since),
// or absent (not marked).
type fileEntry struct {
	workspace.Entry
	Viewed string `json:"viewed,omitempty"`
}

// files lists the diff's files (every file, in file mode) with their marks.
// reviewed holds every mark of the diff, a file's that has left it too: it
// counts again when the file comes back. diff names the diff as git runs it
// (--branch resolved) and its base, or is null in file mode. With reread,
// what --branch compares with is found anew, GitHub asked again.
func (s *Server) files(r *http.Request) (int, any, error) {
	if r.URL.Query().Has("reread") {
		s.ws.ForgetBase()
	}
	d, err := s.diff(r)
	if err != nil {
		return 0, nil, err
	}
	entries, err := d.Files()
	if err != nil {
		return 0, nil, err
	}
	marks, err := s.marksOf(d)
	if err != nil {
		return 0, nil, err
	}
	reviewed := marks.All()
	files := make([]fileEntry, len(entries))
	for i, e := range entries {
		files[i] = fileEntry{Entry: e}
		if id, ok := reviewed[e.Path]; ok && d.DiffMode() {
			files[i].Viewed = "changed"
			if id == e.Hash {
				files[i].Viewed = "viewed"
			}
		}
	}
	var diff any
	var base *workspace.Base
	if d.DiffMode() {
		if base, err = d.Base(); err != nil {
			return 0, nil, err
		}
		diff = map[string]any{"args": d.DiffArgs, "base": base}
	}
	return http.StatusOK, map[string]any{
		"files": files, "reviewed": reviewed, "diff": diff,
		"operation": d.Operation(), "listing": s.keep(d, base, entries),
	}, nil
}

// keep remembers entries as d's listing and answers its id.
func (s *Server) keep(d *workspace.Workspace, base *workspace.Base, entries []workspace.Entry) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00", d.Key())
	if base != nil {
		fmt.Fprintf(h, "%s\x00", base.Commit)
	}
	one := &listing{diff: d.Pinned(base), files: map[string]workspace.Entry{}}
	for _, e := range entries {
		fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s\x00", e.Path, e.OldPath, e.Status, e.Hash)
		one.files[e.Path] = e
	}
	one.id = hex.EncodeToString(h.Sum(nil)[:12])
	s.listingsMu.Lock()
	defer s.listingsMu.Unlock()
	s.listings = slices.DeleteFunc(s.listings, func(old *listing) bool { return old.id == one.id })
	s.listings = slices.Insert(s.listings, 0, one)
	s.listings = s.listings[:min(len(s.listings), listingsKept)]
	return one.id
}

// listed is the diff and paths' entries as the listing r names has them, if
// each is still what is on disk; false has the diff read anew.
func (s *Server) listed(r *http.Request, paths ...string) (*workspace.Workspace, []workspace.Entry, bool) {
	id := r.URL.Query().Get("listing")
	s.listingsMu.Lock()
	i := slices.IndexFunc(s.listings, func(one *listing) bool { return one.id == id })
	var one *listing
	if i >= 0 {
		one = s.listings[i]
	}
	s.listingsMu.Unlock()
	if one == nil {
		return nil, nil, false
	}
	entries := make([]workspace.Entry, len(paths))
	for i, p := range paths {
		e, ok := one.files[p]
		if !ok || !one.diff.Fresh(e) {
			return nil, nil, false
		}
		entries[i] = e
	}
	return one.diff, entries, true
}

// view draws one file of the diff. A file changed since it was reviewed is
// drawn against its snapshot (sinceReview), unless full is given: then the
// whole diff, with the lines changed since in sinceLines.
func (s *Server) view(r *http.Request) (int, any, error) {
	p := r.URL.Query().Get("path")
	if err := review.ValidatePath(p); err != nil {
		return 0, nil, err
	}
	d, entries, ok := s.listed(r, p)
	if !ok {
		var err error
		if d, err = s.diff(r); err != nil {
			return 0, nil, err
		}
		if !d.DiffMode() {
			v, err := d.PlainView(p)
			return http.StatusOK, v, err
		}
		if entries, err = d.Files(); err != nil {
			return 0, nil, err
		}
	}
	i := slices.IndexFunc(entries, func(e workspace.Entry) bool { return e.Path == p })
	if i < 0 {
		v, err := d.PlainView(p)
		return http.StatusOK, v, err
	}
	since, marked, err := s.sinceReview(d, entries[i])
	if err != nil {
		return 0, nil, err
	}
	if marked && r.URL.Query().Get("full") == "" {
		return http.StatusOK, since, nil
	}
	v, err := d.EntryView(entries[i])
	if err != nil {
		return 0, nil, err
	}
	if marked && !since.Binary && !v.Binary {
		for _, l := range since.Lines {
			if l.Kind == "+" {
				v.SinceLines = append(v.SinceLines, l.New)
			}
		}
		v = workspace.WithVersion(v)
	}
	return http.StatusOK, v, nil
}

// sinceReview renders a file of the diff against its reviewed snapshot if it
// has one and has changed since.
func (s *Server) sinceReview(d *workspace.Workspace, entry workspace.Entry) (workspace.View, bool, error) {
	marks, err := s.marksOf(d)
	if err != nil {
		return workspace.View{}, false, err
	}
	id, snapshot, marked, err := marks.Snapshot(entry.Path)
	if err != nil || !marked || id == entry.Hash {
		return workspace.View{}, false, err
	}
	v, err := d.SinceView(entry, snapshot)
	return v, err == nil, err
}

// chooseBase keeps {base}, a branch or a revision, as the current branch's
// base (workspace.ChooseBase): every --branch of the repository has it, until
// {base: ""} has it found again.
func (s *Server) chooseBase(r *http.Request) (int, any, error) {
	var input struct {
		Base string `json:"base"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	if strings.HasPrefix(input.Base, "-") || strings.Contains(input.Base, "..") {
		return 0, nil, badRequest(fmt.Errorf("%q is not a branch or a revision", input.Base))
	}
	if err := s.ws.ChooseBase(input.Base); err != nil {
		return 0, nil, badRequest(err)
	}
	return http.StatusOK, map[string]any{}, nil
}

// revisions are the branches, tags and commits ?q= may mean, to choose a
// base among.
func (s *Server) revisions(r *http.Request) (int, any, error) {
	list, err := s.ws.Revisions(r.URL.Query().Get("q"))
	if err != nil {
		return 0, nil, badRequest(err)
	}
	return http.StatusOK, map[string]any{"revisions": list}, nil
}

func (s *Server) setOverall(r *http.Request) (int, any, error) {
	var input struct {
		Overall string `json:"overall"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{}, s.store.SetOverall(input.Overall)
}

// clearReview deletes every comment and the overall comment, and the marks
// of the diff the query names, if any.
func (s *Server) clearReview(r *http.Request) (int, any, error) {
	d, err := s.diff(r)
	if err != nil {
		return 0, nil, err
	}
	if d.DiffMode() {
		marks, err := s.marksOf(d)
		if err != nil {
			return 0, nil, err
		}
		if err := marks.ClearAll(); err != nil {
			return 0, nil, err
		}
	}
	return http.StatusOK, map[string]any{}, s.store.ClearReview()
}

type markInput struct {
	Path string `json:"path"`
	Hash string `json:"hash"` // empty clears the mark
}

// setReviewed marks files of the diff reviewed with the content the client
// saw (each file's hash from /v1/files), or clears their marks (an empty
// hash): {path, hash}, or several as {files: [{path, hash}, ...]} (a
// folder's files). Either every file is marked or none: a file that is not
// in the diff is refused, one whose content moved on since is a conflict.
func (s *Server) setReviewed(r *http.Request) (int, any, error) {
	var input struct {
		markInput
		Files []markInput `json:"files"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	list := input.Files
	switch {
	case input.Path != "" && list != nil:
		return 0, nil, badRequest(errors.New("give path and hash, or files, not both"))
	case list == nil:
		list = []markInput{input.markInput}
	case len(list) == 0:
		return 0, nil, badRequest(errors.New("no files are given to mark"))
	}
	paths := []string{} // of the files marked; a mark is cleared whatever the file is
	for _, in := range list {
		if in.Hash != "" {
			paths = append(paths, in.Path)
		}
	}
	d, entries, ok := s.listed(r, paths...)
	if !ok {
		var err error
		if d, err = s.diff(r); err != nil {
			return 0, nil, err
		}
		if d.DiffMode() && len(paths) > 0 {
			if entries, err = d.Files(); err != nil {
				return 0, nil, err
			}
		}
	}
	marks, err := s.marksOf(d)
	if err != nil {
		return 0, nil, err
	}
	set := map[string]Snapshot{}
	var clear []string
	for _, in := range list {
		if err := review.ValidatePath(in.Path); err != nil {
			return 0, nil, err
		}
		if in.Hash == "" {
			clear = append(clear, in.Path)
			continue
		}
		i := slices.IndexFunc(entries, func(e workspace.Entry) bool { return e.Path == in.Path })
		if i < 0 {
			return 0, nil, badRequest(&workspace.Sentence{Code: "notInDiff", Values: []string{in.Path}, Text: in.Path + " is not part of this diff"})
		}
		// The snapshot must be what the reviewer saw, not what is there by now.
		if entries[i].Hash != in.Hash {
			return 0, nil, httpError{http.StatusConflict, &workspace.Sentence{Code: "movedOn", Values: []string{in.Path}, Text: in.Path + " changed while marking it reviewed; look at it again"}}
		}
		content, err := d.NewContent(entries[i])
		if err != nil {
			return 0, nil, err
		}
		set[in.Path] = Snapshot{ID: entries[i].Hash, Content: content}
	}
	if err := marks.SetMany(set); err != nil {
		return 0, nil, err
	}
	for _, p := range clear {
		if err := marks.Clear(p); err != nil {
			return 0, nil, err
		}
	}
	return http.StatusOK, map[string]any{}, nil
}

// clearReviewed forgets every mark of the diff the query names.
func (s *Server) clearReviewed(r *http.Request) (int, any, error) {
	d, err := s.diff(r)
	if err != nil {
		return 0, nil, err
	}
	marks, err := s.marksOf(d)
	if err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{}, marks.ClearAll()
}

var objectID = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

// importReviewed takes marks made elsewhere into the diff the query names:
// {marks: {path: id}}, id a git blob id of the repository (the snapshot
// as it was marked; its content is copied now, so the blob may go after)
// or "-" / "deleted" for a file marked as deleted. A file need not be in
// the diff (a mark is kept for a file that left it). An id git does not
// have is skipped and said; the others are imported.
func (s *Server) importReviewed(r *http.Request) (int, any, error) {
	var input struct {
		Marks map[string]string `json:"marks"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	d, err := s.diff(r)
	if err != nil {
		return 0, nil, err
	}
	if !d.DiffMode() {
		return 0, nil, badRequest(errors.New("marks belong to a diff: give scope or args"))
	}
	marks, err := s.marksOf(d)
	if err != nil {
		return 0, nil, err
	}
	type skip struct {
		Path  string `json:"path"`
		Error string `json:"error"`
	}
	skipped := []skip{}
	set := map[string]Snapshot{}
	for _, p := range slices.Sorted(maps.Keys(input.Marks)) {
		id := input.Marks[p]
		if err := review.ValidatePath(p); err != nil {
			return 0, nil, err
		}
		switch {
		case id == "-" || id == workspace.DeletedID:
			set[p] = Snapshot{ID: workspace.DeletedID}
		case !objectID.MatchString(id):
			return 0, nil, badRequest(fmt.Errorf("%s: %q is not a git object id", p, id))
		default:
			content, err := d.ReadBlob(id)
			if err != nil {
				skipped = append(skipped, skip{p, err.Error()})
				continue
			}
			set[p] = Snapshot{ID: id, Content: content}
		}
	}
	if err := marks.SetMany(set); err != nil {
		return 0, nil, err
	}
	return http.StatusOK, map[string]any{"imported": len(set), "skipped": skipped}, nil
}

// announced announces a change (of the reviewed marks, of a base) once fn
// made it, as the store announces its own: every client then reads the files again.
func (s *Server) announced(fn func(*http.Request) (int, any, error)) func(*http.Request) (int, any, error) {
	return func(r *http.Request) (int, any, error) {
		status, value, err := fn(r)
		if err == nil {
			s.broadcast(event{name: "state", data: struct{}{}})
		}
		return status, value, err
	}
}

func (s *Server) setLayout(r *http.Request) (int, any, error) {
	var input struct {
		Layout string `json:"layout"`
	}
	if err := readJSON(r, &input); err != nil {
		return 0, nil, err
	}
	if input.Layout != "inline" && input.Layout != "split" {
		return 0, nil, badRequest(errors.New(`layout must be "inline" or "split"`))
	}
	return http.StatusOK, map[string]any{}, s.prefs.SetLayout(input.Layout)
}

func (s *Server) instructions(*http.Request) (int, any, error) {
	return http.StatusOK, map[string]string{"text": AgentInstructions(s.Endpoint(), s.cliPath, s.ws.Root)}, nil
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	flusher := w.(http.Flusher) // net/http's ResponseWriter always supports it
	ch := make(chan event, 16)
	s.mu.Lock()
	s.clients[ch] = struct{}{}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.clients, ch)
		s.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()
	for {
		select {
		case <-r.Context().Done():
			return
		case ev := <-ch:
			data, err := json.Marshal(ev.data)
			if err != nil {
				panic(err) // events carry plain structs
			}
			if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.name, data); err != nil {
				return // client went away; its context ends this stream
			}
			flusher.Flush()
		}
	}
}

// broadcast sends ev to every connected client and reports whether any was.
func (s *Server) broadcast(ev event) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for ch := range s.clients {
		select {
		case ch <- ev:
		default:
			// The client is far behind; it reads the review again on any
			// event, so dropping one only matters for navigation.
		}
	}
	return len(s.clients) > 0
}
