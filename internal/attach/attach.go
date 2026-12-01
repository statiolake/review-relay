// Package attach is how a front-end that is a program of its own (the VS
// Code extension, the Neovim plugin, DevHub's extension) talks to a review:
// `review-relay attach`, a child process that speaks JSON lines on its
// stdin and stdout.
//
// The review is a server (internal/server), one per workspace root, found
// through its descriptor (internal/session). attach connects to the one
// running for the workspace (another front-end's, the viewer's), or, when
// there is none, runs one in this process (internal/host) for as long as it
// is attached. It then carries the server's HTTP API and its event stream
// over the pipe, so a front-end needs no HTTP client, no discovery and no
// lifecycle of its own (docs/architecture.md lists the API):
//
//	stdin   {"id":1,"method":"GET","path":"/v1/comments"}
//	        {"id":2,"method":"POST","path":"/v1/comments","body":{...}}
//	        {"id":3,"method":"GET","path":"/v1/files?scope=%5B%22--branch%22%5D"}
//	stdout  {"type":"attached","endpoint":"http://127.0.0.1:…","root":"/repo","owner":true,"session":{"root":"/repo",…}}
//	        {"type":"response","id":1,"status":200,"body":{...}}
//	        {"type":"event","name":"state","data":{}}
//	        {"type":"event","name":"navigate","data":{"path":…,"line":…}}
//	        {"type":"error","message":"…"}          (then it exits)
//
// When the server goes away (the front-end that ran it quit), attach
// connects again, to another server or to one it starts, and says so with a
// new "attached" and a "state" event: the front-end reads the review again
// and carries on. Closing stdin (or SIGINT/SIGTERM) detaches; a server this
// process ran stops then, its review already on disk.
package attach

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/statiolake/review-relay/internal/host"
	"github.com/statiolake/review-relay/internal/workspace"
)

// Request is one line of stdin: an HTTP request to the review's API.
type Request struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Path   string          `json:"path"`
	Body   json.RawMessage `json:"body,omitempty"`
}

// Message is one line of stdout.
type Message struct {
	Type string `json:"type"` // attached | response | event | error

	// attached
	Endpoint string          `json:"endpoint,omitempty"`
	Root     string          `json:"root,omitempty"`
	Owner    bool            `json:"owner,omitempty"`
	Session  json.RawMessage `json:"session,omitempty"`

	// response
	ID     int64           `json:"id,omitempty"`
	Status int             `json:"status,omitempty"`
	Body   json.RawMessage `json:"body,omitempty"`

	// event
	Name string          `json:"name,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`

	// error
	Message string `json:"message,omitempty"`
}

// Usage describes the command.
const Usage = `review-relay attach [--workspace PATH] [--no-start]
  For front-ends (VS Code, Neovim, DevHub): JSON lines on stdin/stdout
  carrying the API of the review of PATH's workspace (default: the current
  directory), run in this process while attached when none runs.
  --no-start only uses a review already running, and ends with it.`

// Options are attach's flags.
type Options struct {
	// NoStart only uses a review already running: none is an error, and
	// so is its going away.
	NoStart bool
}

// Run attaches to the review of dir until in ends or a signal arrives.
func Run(dir string, opts Options, in io.Reader, out io.Writer) error {
	a := &attacher{enc: json.NewEncoder(out), api: &http.Client{Timeout: 30 * time.Second}}
	root, err := workspace.Root(dir, nil)
	if err == nil {
		a.link, err = host.Connect(root, host.LinkOptions{
			NoStart: opts.NoStart,
			OnEvent: func(name string, data json.RawMessage) {
				a.write(Message{Type: "event", Name: name, Data: data})
			},
		})
	}
	if err == nil {
		defer a.link.Close()
		err = a.announce()
	}
	if err != nil {
		a.write(Message{Type: "error", Message: err.Error()})
		return err
	}

	requests := make(chan Request)
	ended := make(chan error, 1)
	go func() { ended <- read(in, requests) }()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)

	for {
		select {
		case req := <-requests:
			go a.forward(req)
		case err := <-ended:
			return err
		case <-signals:
			return nil
		case <-a.link.Lost():
			err := a.link.Reconnect()
			if err == nil {
				err = a.announce()
			}
			if err != nil {
				a.write(Message{Type: "error", Message: err.Error()})
				return err
			}
			a.write(Message{Type: "event", Name: "state", Data: json.RawMessage("{}")})
		}
	}
}

func read(in io.Reader, requests chan<- Request) error {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 4<<20)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			return fmt.Errorf("attach: a request is not JSON: %w", err)
		}
		requests <- req
	}
	return scanner.Err()
}

type attacher struct {
	link *host.Link
	api  *http.Client

	wmu sync.Mutex
	enc *json.Encoder
}

func (a *attacher) write(m Message) {
	a.wmu.Lock()
	defer a.wmu.Unlock()
	a.enc.Encode(m) // a broken stdout ends us through stdin soon enough
}

// announce says which review the link reached.
func (a *attacher) announce() error {
	sessionBody, _, err := a.call(http.MethodGet, "/v1/session", nil)
	if err != nil {
		return err
	}
	a.write(Message{Type: "attached", Endpoint: a.link.Endpoint(), Root: a.link.Root(), Owner: a.link.Owner(), Session: sessionBody})
	return nil
}

func (a *attacher) call(method, path string, body json.RawMessage) (json.RawMessage, int, error) {
	endpoint := a.link.Endpoint()
	if endpoint == "" {
		return nil, 0, errors.New("not connected to the review (it is being reached again)")
	}
	if !strings.HasPrefix(path, "/") {
		return nil, 0, fmt.Errorf("path %q must start with /", path)
	}
	var reader io.Reader
	if len(body) > 0 {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, endpoint+path, reader)
	if err != nil {
		return nil, 0, err
	}
	if reader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.api.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, 0, err
	}
	data = bytes.TrimSpace(data)
	if !json.Valid(data) {
		data, _ = json.Marshal(map[string]string{"error": string(data)})
	}
	return data, resp.StatusCode, nil
}

// forward answers one request; a request that cannot reach the server is
// answered 503, and the lost connection is reported (and replaced) apart.
func (a *attacher) forward(req Request) {
	body, status, err := a.call(req.Method, req.Path, req.Body)
	if err != nil {
		body, _ = json.Marshal(map[string]string{"error": err.Error()})
		status = http.StatusServiceUnavailable
	}
	a.write(Message{Type: "response", ID: req.ID, Status: status, Body: body})
}
