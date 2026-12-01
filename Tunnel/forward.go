package tunnel

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tailscale/tailcat"
)

// Mode is how a device chooses its path.
type Mode string

const (
	// Auto lets Tailcat find a direct path and measures it: one that loses too much is left for
	// the relay until the network changes.
	Auto Mode = "auto"
	// Relay never uses a direct path.
	Relay Mode = "relay"
)

// Status is what a forward can say about itself.
type Status struct {
	Port      int    `json:"port"`
	State     string `json:"state"`           // connecting, connected
	Path      string `json:"path,omitempty"`  // direct, relay
	RTTMs     int    `json:"rttMs,omitempty"` // the last round trip, 0 when unknown
	Loss      *int   `json:"loss,omitempty"`  // percent lost on the direct path, once measured
	RelayOnly bool   `json:"relayOnly"`
	Error     string `json:"error,omitempty"`
}

const (
	journalLimit = 256 << 10
	dialTimeout  = 30 * time.Second
)

// Manager holds the forwards of one app. Whether UDP is usable belongs to the network the device
// is on, so the decision to use the relay is one for all of them.
type Manager struct {
	mu       sync.Mutex
	forwards map[string]*forward
	mode     Mode
	relayed  bool // Auto found this network's direct paths bad
	epoch    int  // counts network changes
	logf     func(string, ...any)
	// Where events are written, for reading off a device. Read without the lock: a client is
	// replaced both with it held and without.
	journal atomic.Pointer[string]
	// measure and ping are replaced by tests.
	measure func(context.Context, *tailcat.Client) (int, error)
	ping    func(context.Context, *tailcat.Client) (path string, rttMs int, err error)
}

// NewManager starts with no forwards.
func NewManager(mode Mode, logf func(string, ...any)) *Manager {
	if mode != Relay {
		mode = Auto
	}
	m := &Manager{forwards: map[string]*forward{}, mode: mode, logf: quiet(logf), measure: measureLoss, ping: discoPing}
	setRelayOnly(mode == Relay)
	return m
}

// KeepJournal writes what happens to a file, without addresses. A phone's system log cannot be read
// from outside, and what goes wrong there happens when nobody is looking.
func (m *Manager) KeepJournal(path string) {
	m.journal.Store(&path)
}

func (m *Manager) note(format string, args ...any) {
	writeJournal(m.journalPath(), format, args...)
}

func (m *Manager) journalPath() string {
	if path := m.journal.Load(); path != nil {
		return *path
	}
	return ""
}

// writeJournal keeps the file small: past the limit it starts over.
func writeJournal(path, format string, args ...any) {
	if path == "" {
		return
	}
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if info, err := os.Stat(path); err == nil && info.Size() > journalLimit {
		flags |= os.O_TRUNC
	}
	file, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return
	}
	defer file.Close()
	fmt.Fprintf(file, "%s %s\n", time.Now().Format("01-02 15:04:05"), fmt.Sprintf(format, args...))
}

// label names a forward in the journal without saying its address.
func label(address tailcat.Addr) string {
	sum := sha256.Sum256([]byte(address))
	return hex.EncodeToString(sum[:3])
}

// Open returns the local port for an address, starting a forward if there is none, and replacing
// a listener the system took away while the app was in the background.
func (m *Manager) Open(address string) (Status, error) {
	if _, err := tailcat.ParseAddr(tailcat.Addr(address)); err != nil {
		return Status{}, fmt.Errorf("not a Tailcat address: %w", err)
	}
	m.mu.Lock()
	f := m.forwards[address]
	if f == nil {
		defer m.mu.Unlock()
		f = &forward{manager: m, address: tailcat.Addr(address), status: Status{State: "connecting"}, wake: make(chan struct{}, 1)}
		ctx, cancel := context.WithCancel(context.Background())
		f.cancel = cancel
		// The client before the port: a connection that comes at once has one to go through.
		f.replaceClient()
		if err := f.listen(); err != nil {
			f.stop()
			return Status{}, err
		}
		m.forwards[address] = f
		writeJournal(m.journalPath(), "%s opened on port %d", label(f.address), f.port)
		go f.monitor(ctx)
		return f.statusNow(m), nil
	}
	m.mu.Unlock()
	// The port is asked without the manager's lock: the dial takes up to 300 ms, and every other
	// forward's status and the mode waited on it.
	if err := f.ensureListening(m.journalPath()); err != nil {
		return Status{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return f.statusNow(m), nil
}

// Status reports on an address's forward.
func (m *Manager) Status(address string) (Status, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.forwards[address]
	if f == nil {
		return Status{}, false
	}
	return f.statusNow(m), true
}

// CloseAll ends every forward.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	forwards := m.forwards
	m.forwards = map[string]*forward{}
	m.mu.Unlock()
	for _, f := range forwards {
		f.stop()
	}
}

// SetMode changes how paths are chosen, now.
func (m *Manager) SetMode(mode Mode) {
	if mode != Relay {
		mode = Auto
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.mode == mode {
		return
	}
	m.mode = mode
	m.relayed = false
	m.epoch++
	m.applyLocked()
}

// NetworkChanged is told when the device moves: what was measured no longer holds.
func (m *Manager) NetworkChanged() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.epoch++
	writeJournal(m.journalPath(), "network changed, relayed=%v", m.relayed)
	if m.relayed {
		m.relayed = false
		m.applyLocked()
		return
	}
	for _, f := range m.forwards {
		f.poke()
	}
}

func (m *Manager) relayOnlyLocked() bool { return m.mode == Relay || m.relayed }

// applyLocked sets the switch and replaces each client, since a connection binds its sockets once.
func (m *Manager) applyLocked() {
	setRelayOnly(m.relayOnlyLocked())
	for _, f := range m.forwards {
		f.replaceClient()
		f.poke()
	}
}

// useRelay is what a bad direct path leads to. An epoch that has passed says nothing about this one.
func (m *Manager) useRelay(epoch int, why string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.mode != Auto || m.relayed || epoch != m.epoch {
		return
	}
	m.logf("tunnel: direct path %s, using the relay", why)
	writeJournal(m.journalPath(), "direct path %s, using the relay", why)
	m.relayed = true
	m.applyLocked()
}

type forward struct {
	manager *Manager
	address tailcat.Addr
	cancel  context.CancelFunc
	wake    chan struct{}

	// One asking of the port at a time: two that found it gone each listened again, and the first
	// one's new port was left open with nobody using it.
	relisten sync.Mutex

	mu       sync.Mutex
	client   *tailcat.Client // nil once stopped
	listener net.Listener
	port     int
	dead     bool
	carried  map[net.Conn]bool // what runs through the client now
	replaced int               // clients started over, for the journal
	status   Status
	// When data last came through the tunnel to a local connection, in Unix nanoseconds.
	delivered atomic.Int64
}

// listen takes a local port, the same one if the forward had one, so a connection already told
// the address can come back to it.
func (f *forward) listen() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	// Closed meanwhile (`CloseAll`, as the port was asked): no port is taken again for it.
	if f.client == nil {
		return errors.New("closed")
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", f.port))
	if err != nil && f.port != 0 {
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
	}
	if err != nil {
		return err
	}
	f.listener, f.dead = listener, false
	f.port = listener.Addr().(*net.TCPAddr).Port
	go f.accept(listener)
	return nil
}

// ensureListening asks the port itself. A phone takes listening sockets away from a suspended app,
// and the app comes back and connects before Accept has said so. A connection made here says
// nothing and closes, and carry starts nothing for it.
func (f *forward) ensureListening(journal string) error {
	f.relisten.Lock()
	defer f.relisten.Unlock()
	f.mu.Lock()
	dead, port, listener := f.dead, f.port, f.listener
	f.mu.Unlock()
	if !dead {
		probe, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", port), 300*time.Millisecond)
		if err == nil {
			probe.Close()
			return nil
		}
	}
	writeJournal(journal, "%s port %d gone, listening again", label(f.address), port)
	if listener != nil {
		listener.Close()
	}
	return f.listen()
}

func (f *forward) accept(listener net.Listener) {
	for {
		c, err := listener.Accept()
		if err != nil {
			f.mu.Lock()
			if f.listener == listener {
				f.dead = true
			}
			f.mu.Unlock()
			return
		}
		go f.carry(c)
	}
}

func (f *forward) carry(c net.Conn) {
	f.mu.Lock()
	// Stopped as it came: nothing takes it, and nothing would close it.
	if f.client == nil {
		f.mu.Unlock()
		c.Close()
		return
	}
	if f.carried == nil {
		f.carried = map[net.Conn]bool{}
	}
	f.carried[c] = true
	f.mu.Unlock()
	defer func() {
		c.Close()
		f.mu.Lock()
		delete(f.carried, c)
		f.mu.Unlock()
	}()
	// The app speaks first, always: nothing has to be reached until it does.
	first := make([]byte, 32*1024)
	n, err := c.Read(first)
	if err != nil {
		return
	}
	client := f.currentClient()
	if client == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), dialTimeout)
	defer cancel()
	up, err := client.DialTCPPort(ctx, HostPort)
	if err != nil {
		f.note(func(s *Status) { s.Error = err.Error() })
		f.manager.note("%s dial failed: %v", label(f.address), err)
		return
	}
	if _, err := up.Write(first[:n]); err != nil {
		up.Close()
		return
	}
	tailcat.ProxyConns(watched{Conn: c, delivered: &f.delivered}, up)
}

// watched notes when data from the tunnel reaches a local connection: a forward whose traffic
// comes is alive, whatever its checks say.
type watched struct {
	net.Conn
	delivered *atomic.Int64
}

func (w watched) Write(b []byte) (int, error) {
	n, err := w.Conn.Write(b)
	if n > 0 {
		w.delivered.Store(time.Now().UnixNano())
	}
	return n, err
}

// CloseWrite passes the half-close on, as the proxy does to a connection that has it.
func (w watched) CloseWrite() error {
	if half, ok := w.Conn.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return w.Conn.Close()
}

// carrying says data came through the tunnel lately.
func (f *forward) carrying() bool {
	at := f.delivered.Load()
	return at != 0 && time.Since(time.Unix(0, at)) < busyWindow
}

func (f *forward) currentClient() *tailcat.Client {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.client
}

// replaceClient starts over with a new connection. What ran through the old one is closed now, not
// left to time out, so the app reconnects at once.
func (f *forward) replaceClient() {
	f.mu.Lock()
	old := f.client
	f.client = &tailcat.Client{Server: f.address, Logf: f.manager.logf}
	f.status.State, f.status.Path, f.status.RTTMs = "connecting", "", 0
	carried := f.carried
	f.carried = nil
	f.replaced++
	count := f.replaced
	f.mu.Unlock()
	writeJournal(f.manager.journalPath(), "%s client %d, closing %d connections", label(f.address), count, len(carried))
	for c := range carried {
		c.Close()
	}
	if old != nil {
		go old.Close()
	}
}

func (f *forward) note(change func(*Status)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(&f.status)
}

func (f *forward) poke() {
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

// statusNow needs the manager's lock held.
func (f *forward) statusNow(m *Manager) Status {
	f.mu.Lock()
	defer f.mu.Unlock()
	status := f.status
	status.Port = f.port
	status.RelayOnly = m.relayOnlyLocked()
	return status
}

func (f *forward) stop() {
	f.cancel()
	f.mu.Lock()
	listener, client, carried := f.listener, f.client, f.carried
	f.listener, f.client, f.carried = nil, nil, nil
	f.mu.Unlock()
	for c := range carried {
		c.Close()
	}
	if listener != nil {
		listener.Close()
	}
	if client != nil {
		go client.Close()
	}
}

// StatusJSON is how the status crosses into another language.
func StatusJSON(status Status) string {
	data, _ := json.Marshal(status)
	return string(data)
}
