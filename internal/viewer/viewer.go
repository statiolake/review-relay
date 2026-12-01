// Package viewer is the standalone viewer's front-end: its page (assets/),
// served to the window (or a browser) by a small loopback proxy of its own
// that carries the page's API calls to the review of the workspace root —
// the one running (an editor's, DevHub's, another window's) or one this
// process runs — and to the next one when that goes away. The page is a
// client of the one API like every front-end; the proxy only adds the
// window's diff to each call (args=), so the review serves every window's
// diff at once.
package viewer

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"

	"github.com/statiolake/review-relay/internal/host"
	"github.com/statiolake/review-relay/internal/workspace"
)

//go:embed assets
var assets embed.FS

// Front is one window's front-end: its proxy and its link to the review.
type Front struct {
	link     *host.Link
	diffArgs string // the window's diff as the args query value; "" for file mode
	addr     string
	http     *http.Server

	failed    chan error
	done      chan struct{}
	closeOnce sync.Once
}

// Open links to the review of ws's root (ws's environment is git's in a
// review this process runs) and serves ws's diff to a page.
func Open(ws *workspace.Workspace) (*Front, error) {
	link, err := host.Connect(ws.Root, host.LinkOptions{Env: ws.Env()})
	if err != nil {
		return nil, err
	}
	f := &Front{link: link, failed: make(chan error, 1), done: make(chan struct{})}
	if ws.DiffMode() {
		encoded, err := json.Marshal(ws.DiffArgs)
		if err != nil {
			link.Close()
			return nil, err
		}
		f.diffArgs = string(encoded)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		link.Close()
		return nil, err
	}
	f.addr = ln.Addr().String()
	f.http = &http.Server{Handler: f.Handler()}
	served := make(chan error, 1)
	go func() { served <- f.http.Serve(ln) }()
	go f.follow(served)
	return f, nil
}

// follow reaches the next review whenever the linked one goes away, and
// reports what stops the front-end on its own.
func (f *Front) follow(served <-chan error) {
	defer close(f.failed)
	for {
		select {
		case <-f.done:
			return
		case err := <-served:
			if !errors.Is(err, http.ErrServerClosed) {
				f.failed <- fmt.Errorf("the viewer's server stopped: %w", err)
			}
			return
		case <-f.link.Lost():
			select {
			case <-f.done:
				return
			default:
			}
			if err := f.link.Reconnect(); err != nil {
				f.failed <- err
				return
			}
		}
	}
}

// URL is the page to load in the window.
func (f *Front) URL() string { return "http://" + f.addr + "/" }

// Endpoint is the linked review's base URL (empty while it is reached again).
func (f *Front) Endpoint() string { return f.link.Endpoint() }

// Failed yields the error that stopped the front-end, if it stops on its
// own; it is closed without a value once Close stops it.
func (f *Front) Failed() <-chan error { return f.failed }

// Close stops the page's server and leaves the review; a review this
// process ran stops (its comments and marks are on disk) and the other
// front-ends reach the next one.
func (f *Front) Close() error {
	var err error
	f.closeOnce.Do(func() {
		close(f.done)
		err = f.http.Close()
		f.link.Close()
	})
	return err
}

// Handler serves the page and proxies its API calls. Tests may use it
// after SetAddr.
func (f *Front) Handler() http.Handler {
	static, err := fs.Sub(assets, "assets")
	if err != nil {
		panic(err) // the embedded directory is fixed at build time
	}
	mux := http.NewServeMux()
	mux.Handle("GET /{$}", http.FileServerFS(static))
	mux.Handle("GET /app.js", http.FileServerFS(static))
	mux.Handle("GET /style.css", http.FileServerFS(static))
	mux.Handle("GET /icon.svg", http.FileServerFS(static))
	mux.Handle("GET /highlight/", http.FileServerFS(static))
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			target, _ := url.Parse(pr.In.Context().Value(targetKey{}).(string))
			pr.SetURL(target)
			pr.Out.Header.Del("Origin") // the review refuses browsers; this proxy vouches
			query := pr.Out.URL.Query()
			if f.diffArgs != "" && !query.Has("args") && !query.Has("scope") {
				query.Set("args", f.diffArgs)
				pr.Out.URL.RawQuery = query.Encode()
			}
		},
		FlushInterval: -1, // the event stream
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			writeError(w, http.StatusBadGateway, "the review did not answer: "+err.Error())
		},
	}
	mux.HandleFunc("/v1/", func(w http.ResponseWriter, r *http.Request) {
		endpoint := f.link.Endpoint()
		if endpoint == "" {
			writeError(w, http.StatusServiceUnavailable, "the review is being reached again")
			return
		}
		proxy.ServeHTTP(w, r.WithContext(contextWith(r, endpoint)))
	})
	return f.guard(mux)
}

// SetAddr fixes the host:port the guard accepts, for tests using Handler.
func (f *Front) SetAddr(addr string) { f.addr = addr }

// guard only lets through requests addressed to this proxy by name (which
// defeats DNS rebinding) from its own page or from no page at all.
func (f *Front) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != f.addr {
			writeError(w, http.StatusForbidden, "Unexpected Host header.")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+f.addr {
			writeError(w, http.StatusForbidden, "Browser-origin requests are not allowed.")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": strings.TrimSpace(message)})
}

type targetKey struct{}

func contextWith(r *http.Request, endpoint string) context.Context {
	return context.WithValue(r.Context(), targetKey{}, endpoint)
}
