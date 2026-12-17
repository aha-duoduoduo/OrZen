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

type Mode string

const (
	// Auto lets Tailcat find a direct path and measures it: one that loses too much is left for
	// the relay until the network changes.
	Auto Mode = "auto"
	// Relay never uses a direct path.
	Relay Mode = "relay"
)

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

type Manager struct {
	mu       sync.Mutex
	forwards map[string]*forward
	mode     Mode
	relayed  bool // Auto found this network's direct paths bad
	epoch    int  // counts network changes
	logf     func(string, ...any)
	journal atomic.Pointer[string]
	measure func(context.Context, *tailcat.Client) (int, error)
	ping    func(context.Context, *tailcat.Client) (path string, rttMs int, err error)
}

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

func label(address tailcat.Addr) string {
	sum := sha256.Sum256([]byte(address))
	return hex.EncodeToString(sum[:3])
}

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
	if err := f.ensureListening(m.journalPath()); err != nil {
		return Status{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return f.statusNow(m), nil
}

func (m *Manager) Status(address string) (Status, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	f := m.forwards[address]
	if f == nil {
		return Status{}, false
	}
	return f.statusNow(m), true
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	forwards := m.forwards
	m.forwards = map[string]*forward{}
	m.mu.Unlock()
	for _, f := range forwards {
		f.stop()
	}
}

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

func (m *Manager) applyLocked() {
	setRelayOnly(m.relayOnlyLocked())
	for _, f := range m.forwards {
		f.replaceClient()
		f.poke()
	}
}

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

	relisten sync.Mutex

	mu       sync.Mutex
	client   *tailcat.Client // nil once stopped
	listener net.Listener
	port     int
	dead     bool
	carried  map[net.Conn]bool // what runs through the client now
	replaced int               // clients started over, for the journal
	status   Status
	delivered atomic.Int64
}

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

func (w watched) CloseWrite() error {
	if half, ok := w.Conn.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return w.Conn.Close()
}

func (f *forward) carrying() bool {
	at := f.delivered.Load()
	return at != 0 && time.Since(time.Unix(0, at)) < busyWindow
}

func (f *forward) currentClient() *tailcat.Client {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.client
}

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

func StatusJSON(status Status) string {
	data, _ := json.Marshal(status)
	return string(data)
}
