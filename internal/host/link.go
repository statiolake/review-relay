package host

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/statiolake/review-relay/internal/session"
	"github.com/statiolake/review-relay/internal/workspace"
)

// LinkOptions shape a Link.
type LinkOptions struct {
	// NoStart only uses a review already running: none is an error, and
	// so is its going away for good.
	NoStart bool
	// Env ("KEY=value") is git's environment in a review this link runs.
	Env []string
	// OnEvent receives the review's events (state, navigate) as they come.
	OnEvent func(name string, data json.RawMessage)
}

// Link is a front-end's hold on the review of a root: the review running
// for it, or one it runs in this process while linked. Lost is closed when
// that review goes away (the process running it quit); Reconnect then
// reaches the next one, or runs it.
type Link struct {
	root string
	opts LinkOptions

	mu       sync.Mutex
	endpoint string
	own      *Review       // the review this process runs, if it does
	lost     chan struct{} // closed when the current connection is gone
	stream   io.Closer
}

// Connect links to the review of root (a workspace root, workspace.Root).
func Connect(root string, opts LinkOptions) (*Link, error) {
	l := &Link{root: root, opts: opts}
	if err := l.connect(); err != nil {
		return nil, err
	}
	return l, nil
}

// Root is the workspace root linked to.
func (l *Link) Root() string { return l.root }

// Endpoint is the review's base URL; empty while it is being reached again.
func (l *Link) Endpoint() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.endpoint
}

// Owner reports whether this process runs the review.
func (l *Link) Owner() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.own != nil
}

// Lost is closed when the current review goes away.
func (l *Link) Lost() <-chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.lost
}

func (l *Link) connect() error {
	endpoint, err := session.Lookup(l.root)
	var own *Review
	if err != nil && l.opts.NoStart {
		return err
	}
	if err != nil {
		ws, err := workspace.OpenEnv(l.root, nil, l.opts.Env)
		if err != nil {
			return err
		}
		own, err = Start(ws)
		switch {
		case errors.Is(err, session.ErrRunning):
			// Another front-end started it a moment ago.
			if endpoint, err = session.Lookup(l.root); err != nil {
				return err
			}
		case err != nil:
			return err
		default:
			endpoint = own.Endpoint
		}
	}
	lost := make(chan struct{})
	stream, err := l.follow(endpoint, lost)
	if err != nil {
		if own != nil {
			own.Close()
		}
		return err
	}
	l.mu.Lock()
	l.endpoint, l.own, l.lost, l.stream = endpoint, own, lost, stream
	l.mu.Unlock()
	if own != nil {
		go func() {
			if err, failed := <-own.Failed(); failed {
				fmt.Fprintln(os.Stderr, "review-relay:", err)
				stream.Close() // ends the stream, which reports the loss
			}
		}()
	}
	return nil
}

// Reconnect replaces a review that went away.
func (l *Link) Reconnect() error {
	l.Close()
	var err error
	tries := 25
	if l.opts.NoStart {
		tries = 3 // the next review may be coming up; none is not ours to start
	}
	for try := 0; try < tries; try++ {
		// Spread out the front-ends that lost the same review, so one
		// starts the next and the others find it.
		time.Sleep(time.Duration(100+rand.IntN(300)) * time.Millisecond)
		if err = l.connect(); err == nil {
			return nil
		}
	}
	return fmt.Errorf("the review went away and could not be reached again: %w", err)
}

// Close drops the connection and stops the review this process runs; its
// comments and marks are on disk, and the other front-ends reach the next.
func (l *Link) Close() {
	l.mu.Lock()
	own, stream := l.own, l.stream
	l.own, l.stream, l.endpoint = nil, nil, ""
	l.mu.Unlock()
	if stream != nil {
		stream.Close()
	}
	if own != nil {
		own.Close()
	}
}

// follow opens the review's event stream and relays it; lost is closed when
// the stream ends.
func (l *Link) follow(endpoint string, lost chan struct{}) (io.Closer, error) {
	resp, err := http.Get(endpoint + "/v1/events")
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("the review's event stream answered %s", resp.Status)
	}
	go func() {
		defer close(lost)
		defer resp.Body.Close()
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 64*1024), 4<<20)
		var name string
		for scanner.Scan() {
			line := scanner.Text()
			switch {
			case strings.HasPrefix(line, "event: "):
				name = strings.TrimPrefix(line, "event: ")
			case strings.HasPrefix(line, "data: ") && name != "":
				if l.opts.OnEvent != nil {
					l.opts.OnEvent(name, json.RawMessage(strings.TrimPrefix(line, "data: ")))
				}
				name = ""
			}
		}
	}()
	return resp.Body, nil
}
