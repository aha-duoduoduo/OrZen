package tunnel

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
)

func host(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	return listener.Addr().String()
}

func relay(t *testing.T) *tailcfg.DERPRegion {
	t.Helper()
	derpMap := integration.RunDERPAndSTUN(t, t.Logf, "127.0.0.1")
	for _, region := range derpMap.Regions {
		testRegion = region
		t.Cleanup(func() { testRegion = nil })
		return region
	}
	t.Fatal("no relay")
	return nil
}

func serving(t *testing.T, dir, target string, relayOnly bool) *Server {
	t.Helper()
	server, err := Serve(context.Background(), ServeOptions{Dir: dir, Target: target, RelayOnly: relayOnly})
	if err != nil {
		t.Fatal(err)
	}
	return server
}

func through(port int, line string) error {
	c, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", port), 5*time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(20 * time.Second))
	if _, err := c.Write([]byte(line)); err != nil {
		return err
	}
	buffer := make([]byte, len(line))
	if _, err := io.ReadFull(c, buffer); err != nil {
		return err
	}
	if string(buffer) != line {
		return fmt.Errorf("got %q", buffer)
	}
	return nil
}

// logs is t.Logf until the test ends: clients close behind it, and a log line then ends the run.
func logs(t *testing.T) func(string, ...any) {
	var mu sync.Mutex
	over := false
	t.Cleanup(func() { mu.Lock(); over = true; mu.Unlock() })
	return func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		if !over {
			t.Logf(format, args...)
		}
	}
}

func waitFor(t *testing.T, what string, seconds int, ok func() bool) {
	t.Helper()
	for i := 0; i < seconds*4; i++ {
		if ok() {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatalf("after %d s: not %s", seconds, what)
}

func path(m *Manager, address string) string {
	status, _ := m.Status(address)
	return status.Path
}

func TestCarriesTheHostAndFindsADirectPath(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	defer m.CloseAll()
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	if err := through(status.Port, "hello"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "direct", 30, func() bool { return path(m, server.Address()) == "direct" })
	if err := through(status.Port, "still here"); err != nil {
		t.Fatal(err)
	}
}

func TestRelayOnlyStaysOnTheRelay(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Relay, logs(t))
	defer m.CloseAll()
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	if err := through(status.Port, "hello"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "on the relay", 20, func() bool { return path(m, server.Address()) == "relay" })
	for i := 0; i < 15; i++ {
		time.Sleep(time.Second)
		if p := path(m, server.Address()); p == "direct" {
			t.Fatal("went direct")
		}
	}
	if err := through(status.Port, "still here"); err != nil {
		t.Fatal(err)
	}
}

func TestLossyDirectPathFallsBackUntilTheNetworkChanges(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	var loss atomic.Int32
	loss.Store(27)
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return int(loss.Load()), nil }
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "falling back", 40, func() bool {
		s, _ := m.Status(server.Address())
		return s.RelayOnly && s.Path == "relay"
	})
	if err := through(status.Port, "over the relay"); err != nil {
		t.Fatal(err)
	}
	after, _ := m.Status(server.Address())
	if after.Port != status.Port {
		t.Fatalf("port moved from %d to %d", status.Port, after.Port)
	}
	loss.Store(0)
	m.NetworkChanged()
	waitFor(t, "direct again", 40, func() bool {
		s, _ := m.Status(server.Address())
		return !s.RelayOnly && s.Path == "direct"
	})
	if err := through(status.Port, "direct again"); err != nil {
		t.Fatal(err)
	}
}

// One host behind a proxy that loses packets put every host on the relay, and cut what the others
// carried (until 2026-12-29).
func TestALossyPathToOneHostLeavesTheOthersDirect(t *testing.T) {
	relay(t)
	bad, good := serving(t, t.TempDir(), host(t), false), serving(t, t.TempDir(), host(t), false)
	defer bad.Close()
	defer good.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	var lossy atomic.Bool
	m.measure = func(_ context.Context, client *tailcat.Client) (int, error) {
		if lossy.Load() && string(client.Server) == bad.Address() {
			return 27, nil
		}
		return 0, nil
	}
	if _, err := m.Open(bad.Address()); err != nil {
		t.Fatal(err)
	}
	status, err := m.Open(good.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "both direct", 40, func() bool {
		return path(m, bad.Address()) == "direct" && path(m, good.Address()) == "direct"
	})
	open, err := net.Dial("tcp4", fmt.Sprintf("127.0.0.1:%d", status.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	echo := func() error {
		open.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := open.Write([]byte("x")); err != nil {
			return err
		}
		_, err := io.ReadFull(open, make([]byte, 1))
		return err
	}
	if err := echo(); err != nil {
		t.Fatal(err)
	}
	lossy.Store(true)
	m.NetworkChanged()
	waitFor(t, "the lossy one on the relay", 40, func() bool {
		s, _ := m.Status(bad.Address())
		return s.Path == "relay" && s.Why == Lossy && s.Loss != nil && *s.Loss == 27
	})
	for i := 0; i < 10; i++ {
		if s, _ := m.Status(good.Address()); s.Path != "direct" || s.RelayOnly {
			t.Fatalf("the other one: %+v", s)
		}
		time.Sleep(time.Second)
	}
	if err := echo(); err != nil {
		t.Fatal("the other one's connection was cut:", err)
	}
}

func TestADirectPathThatKeepsStoppingFallsBackToTheRelay(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	// Clean whenever it is measured, as a path whose loss comes in bursts measures between them.
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	var stops atomic.Int32
	real := m.ping
	m.ping = func(ctx context.Context, client *tailcat.Client) (string, int, error) {
		if stops.Load() > 0 {
			stops.Add(-1)
			return "", 0, context.DeadlineExceeded
		}
		return real(ctx, client)
	}
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a direct path", 40, func() bool { return path(m, server.Address()) == "direct" })
	stops.Store(2)
	waitFor(t, "falling back", 60, func() bool {
		s, _ := m.Status(server.Address())
		return s.Why == Unsteady && s.Path == "relay"
	})
	if err := through(status.Port, "over the relay"); err != nil {
		t.Fatal(err)
	}
}

func TestAForwardCarryingDataIsKeptWhenItsChecksFail(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	var failing atomic.Bool
	real := m.ping
	m.ping = func(ctx context.Context, client *tailcat.Client) (string, int, error) {
		if failing.Load() {
			return "", 0, context.DeadlineExceeded
		}
		return real(ctx, client)
	}
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a path", 40, func() bool { return path(m, server.Address()) != "" })
	c, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", status.Port), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	failing.Store(true)
	m.NetworkChanged() // checks every 2 s from now
	buffer := make([]byte, 5)
	for end := time.Now().Add(12 * time.Second); time.Now().Before(end); {
		c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := c.Write([]byte("chunk")); err != nil {
			t.Fatalf("cut while carrying: %v", err)
		}
		if _, err := io.ReadFull(c, buffer); err != nil {
			t.Fatalf("cut while carrying: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if s, _ := m.Status(server.Address()); s.State == "connecting" {
		t.Fatal("replaced while carrying")
	}
	waitFor(t, "replaced once quiet", 90, func() bool {
		s, _ := m.Status(server.Address())
		return s.State == "connecting"
	})
}

func TestChangingPathClosesWhatRunsThroughTheOldOneAtOnce(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("tcp4", fmt.Sprintf("127.0.0.1:%d", status.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(c, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	m.SetMode(Relay)
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := c.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
		t.Fatalf("still open after the path changed: %v", err)
	}
	if err := through(status.Port, "over the relay"); err != nil {
		t.Fatal(err)
	}
}

func TestOpenFindsAListenerTakenAwayWithoutNotice(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	journal := filepath.Join(t.TempDir(), "journal")
	m.KeepJournal(journal)
	defer m.CloseAll()
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	if err := through(status.Port, "before"); err != nil {
		t.Fatal(err)
	}
	f := m.forwards[server.Address()]
	f.mu.Lock()
	f.listener.Close()
	f.dead = false
	f.mu.Unlock()
	again, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	if again.Port != status.Port {
		t.Fatalf("port moved from %d to %d", status.Port, again.Port)
	}
	if err := through(again.Port, "after"); err != nil {
		t.Fatal(err)
	}
	written, _ := os.ReadFile(journal)
	if !strings.Contains(string(written), "listening again") || strings.Contains(string(written), server.Address()) {
		t.Fatalf("journal: %s", written)
	}
}

// US and HK from the Mac lost 22 and 42% in the first seconds and 2 to 7% after: two bad measurements
// in a row put such a path on the relay, and there it stayed (until 2026-12-29).
func TestABurstOfLossIsNotAPathsUsualLoss(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	var measured atomic.Int32
	m.measure = func(context.Context, *tailcat.Client) (int, error) {
		if measured.Add(1) <= 2 {
			return 30, nil
		}
		return 0, nil
	}
	if _, err := m.Open(server.Address()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "measured enough", 40, func() bool { return measured.Load() >= 6 })
	if s, _ := m.Status(server.Address()); s.RelayOnly {
		t.Fatal("one burst moved it to the relay")
	}
}

func TestADirectPathThatWasLeftIsTriedAgain(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	m.retryDirect = time.Second
	var loss atomic.Int32
	loss.Store(27)
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return int(loss.Load()), nil }
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "falling back", 40, func() bool {
		s, _ := m.Status(server.Address())
		return s.Why == Lossy && s.Path == "relay"
	})
	loss.Store(3)
	waitFor(t, "direct again on the same network", 60, func() bool {
		s, _ := m.Status(server.Address())
		return s.Why == "" && s.Path == "direct"
	})
	if err := through(status.Port, "direct again"); err != nil {
		t.Fatal(err)
	}
}

func TestMeasuresARealDirectPath(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	if _, err := m.Open(server.Address()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "measured", 40, func() bool {
		s, _ := m.Status(server.Address())
		return s.Loss != nil
	})
	s, _ := m.Status(server.Address())
	if *s.Loss != 0 || s.RelayOnly {
		t.Fatalf("on this machine: %+v, loss %d", s, *s.Loss)
	}
}

func TestSurvivesTheServerRestarting(t *testing.T) {
	relay(t)
	dir, target := t.TempDir(), host(t)
	server := serving(t, dir, target, false)
	address := server.Address()
	m := NewManager(Auto, logs(t))
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	defer m.CloseAll()
	status, err := m.Open(address)
	if err != nil {
		t.Fatal(err)
	}
	if err := through(status.Port, "before"); err != nil {
		t.Fatal(err)
	}
	server.Close()
	time.Sleep(2 * time.Second)
	again := serving(t, dir, target, false)
	defer again.Close()
	if again.Address() != address {
		t.Fatalf("the address changed: %s", again.Address())
	}
	started := time.Now()
	waitFor(t, "carrying again", 90, func() bool { return through(status.Port, "after") == nil })
	t.Logf("carrying again after %v", time.Since(started).Round(time.Second))
}

func TestSeveralClientsShareAnAddress(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	first, second := NewManager(Auto, logs(t)), NewManager(Auto, logs(t))
	for _, m := range []*Manager{first, second} {
		m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
		defer m.CloseAll()
		status, err := m.Open(server.Address())
		if err != nil {
			t.Fatal(err)
		}
		if err := through(status.Port, "hello"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestParseRelay(t *testing.T) {
	region, err := ParseRelay("derp.example.com:8445?cert=sha256-raw:ab&stun=3479")
	if err != nil {
		t.Fatal(err)
	}
	node := region.Nodes[0]
	if node.HostName != "derp.example.com" || node.DERPPort != 8445 || node.CertName != "sha256-raw:ab" || node.STUNPort != 3479 {
		t.Fatalf("%+v", node)
	}
	if _, err := ParseRelay("://"); err == nil {
		t.Fatal("no error")
	}
}

func TestAClosedForwardTakesNoConnectionAndChecksNothing(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	if _, err := m.Open(server.Address()); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	f := m.forwards[server.Address()]
	m.mu.Unlock()
	m.CloseAll()
	local, app := net.Pipe()
	go app.Write([]byte("hello"))
	f.carry(local)
	if _, _, err := f.check(context.Background()); err == nil {
		t.Fatal("a closed forward checked a path")
	}
}

func TestADirectPathIsNotLeftWhileItCarriesNorForAFailureOnAnotherNetwork(t *testing.T) {
	relay(t)
	server := serving(t, t.TempDir(), host(t), false)
	defer server.Close()
	m := NewManager(Auto, logs(t))
	defer m.CloseAll()
	m.measure = func(context.Context, *tailcat.Client) (int, error) { return 0, nil }
	var failing atomic.Bool
	var checks atomic.Int32
	m.ping = func(ctx context.Context, client *tailcat.Client) (string, int, error) {
		fail := failing.Load()
		checks.Add(1)
		if fail {
			return "", 0, context.DeadlineExceeded
		}
		return "direct", 1, nil
	}
	status, err := m.Open(server.Address())
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a direct path", 40, func() bool { return path(m, server.Address()) == "direct" })
	c, err := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", status.Port), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	failing.Store(true)
	m.NetworkChanged() // checks every 2 s from now
	buffer := make([]byte, 5)
	for end := time.Now().Add(7 * time.Second); time.Now().Before(end); {
		c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := c.Write([]byte("chunk")); err != nil {
			t.Fatalf("cut while carrying: %v", err)
		}
		if _, err := io.ReadFull(c, buffer); err != nil {
			t.Fatalf("cut while carrying: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if s, _ := m.Status(server.Address()); s.RelayOnly {
		t.Fatal("left the direct path while carrying")
	}
	c.Close()
	failing.Store(false)
	time.Sleep(time.Duration(busyWindow))
	waitFor(t, "a direct path", 40, func() bool { return path(m, server.Address()) == "direct" })
	for _, change := range []bool{false, true} {
		before := checks.Load()
		failing.Store(true)
		if change {
			m.NetworkChanged()
		}
		waitFor(t, "a failed check", 30, func() bool { return checks.Load() > before })
		failing.Store(false)
		time.Sleep(100 * time.Millisecond)
	}
	if s, _ := m.Status(server.Address()); s.RelayOnly {
		t.Fatal("a failure on the last network counted on this one")
	}
}
