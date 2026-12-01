// Package tunnel carries the connection between an OrZen app and a Host over Tailcat
// (github.com/tailscale/tailcat): no account, no VPN slot, no open port. The Host's side runs
// Serve beside the Host; the app's side runs a Manager, which holds a forward from a local port.
// The Host's protocol goes through as it is, so neither end knows about the tunnel. See
// docs/connection.md.
package tunnel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/envknob"
	"tailscale.com/tailcfg"
)

const (
	// HostPort is the port the Host answers on inside the tunnel, whatever it listens on outside.
	HostPort uint16 = 8765
	// EchoPort answers UDP with what it gets, for measuring a direct path's loss.
	EchoPort uint16 = 8766
)

// setRelayOnly makes UDP sockets bound from now on never carry anything, which leaves the relay.
// It is Tailscale's debug switch, read when a connection binds: it covers the whole process, and
// connections that are already up keep their sockets until they are replaced. The version is
// pinned, and a test checks that the switch still does this.
func setRelayOnly(on bool) {
	envknob.Setenv("TS_DEBUG_ALWAYS_USE_DERP", strconv.FormatBool(on))
}

// ParseRelay reads a relay of one's own: host or host:port, optionally
// ?cert=sha256-raw:… for a self-signed certificate and &stun=port. The bare host needs a real
// certificate on 443.
func ParseRelay(text string) (*tailcfg.DERPRegion, error) {
	text = strings.TrimSpace(text)
	if !strings.Contains(text, "://") {
		text = "derp://" + text
	}
	address, err := url.Parse(text)
	if err != nil || address.Hostname() == "" {
		return nil, fmt.Errorf("relay %q: not host[:port]", text)
	}
	node := &tailcfg.DERPNode{
		Name: "1", RegionID: 900, HostName: address.Hostname(), CertName: address.Query().Get("cert"),
		// A relay on a port of its own has no STUN unless told; -1 turns it off.
		STUNPort: -1,
	}
	if port := address.Port(); port != "" {
		if node.DERPPort, err = strconv.Atoi(port); err != nil {
			return nil, fmt.Errorf("relay %q: bad port", text)
		}
	}
	if stun := address.Query().Get("stun"); stun != "" {
		if node.STUNPort, err = strconv.Atoi(stun); err != nil {
			return nil, fmt.Errorf("relay %q: bad STUN port", text)
		}
	}
	return &tailcfg.DERPRegion{RegionID: 900, RegionCode: "orzen", RegionName: "OrZen", Nodes: []*tailcfg.DERPNode{node}}, nil
}

// ServeOptions says what a Host's side of the tunnel serves.
type ServeOptions struct {
	// Dir keeps the key, so the address stays the same across restarts.
	Dir string
	// Target is the Host's own address.
	Target string
	// Relay is a relay of one's own (ParseRelay); empty uses the public ones.
	Relay string
	// RelayOnly never uses a direct path, for a machine whose UDP is known to be bad.
	RelayOnly bool
	Logf      func(format string, args ...any)
}

// Server is a running Host's side of the tunnel.
type Server struct {
	inner *tailcat.Server
}

// Serve starts answering at the address kept in Dir, made the first time.
func Serve(ctx context.Context, options ServeOptions) (*Server, error) {
	setRelayOnly(options.RelayOnly)
	key, err := loadKey(ctx, options.Dir, options.Relay)
	if err != nil {
		return nil, err
	}
	dial := net.Dialer{Timeout: 10 * time.Second}
	inner := &tailcat.Server{
		Key:          key.Private,
		PresharedKey: key.Public.PresharedKey,
		Region:       key.Public.Region[0],
		Logf:         quiet(options.Logf),
		OnTCP: func(port uint16) func(net.Conn) {
			if port != HostPort {
				return nil
			}
			return func(c net.Conn) {
				host, err := dial.DialContext(context.Background(), "tcp", options.Target)
				if err != nil {
					c.Close()
					return
				}
				tailcat.ProxyConns(c, host)
			}
		},
		OnUDP: func(port uint16) func(tailcat.ConnPacketConn) {
			if port != EchoPort {
				return nil
			}
			return echo
		},
	}
	if err := inner.StartContext(ctx); err != nil {
		return nil, err
	}
	return &Server{inner: inner}, nil
}

// Address is what a device needs to reach this Host, besides the Host's own token.
func (s *Server) Address() string { return string(s.inner.TailcatAddr()) }

// Close stops answering.
func (s *Server) Close() error { return s.inner.Close() }

func echo(c tailcat.ConnPacketConn) {
	defer c.Close()
	buffer := make([]byte, tailcat.MaxUDPPayload)
	for {
		c.SetReadDeadline(time.Now().Add(30 * time.Second))
		n, err := c.Read(buffer)
		if err != nil {
			return
		}
		if _, err := c.Write(buffer[:n]); err != nil {
			return
		}
	}
}

// loadKey reads the kept key, or makes one. A new relay keeps the identity and changes only where
// the address says to meet, so the address changes and devices have to learn it again.
func loadKey(ctx context.Context, dir, relay string) (*tailcat.PrivateKey, error) {
	path := filepath.Join(dir, "key.json")
	key := &tailcat.PrivateKey{}
	data, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(data, key); err != nil {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
	case errors.Is(err, os.ErrNotExist):
		key = tailcat.NewPrivateKey()
	default:
		return nil, err
	}
	keptRelay, _ := os.ReadFile(path + ".relay")
	if len(key.Public.Region) == 0 || string(keptRelay) != relay {
		region, err := relayRegion(ctx, relay)
		if err != nil {
			return nil, err
		}
		key.Public.Region = []*tailcfg.DERPRegion{region}
	}
	data, err = json.MarshalIndent(key, "", "\t")
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := writeWhole(path, data); err != nil {
		return nil, err
	}
	return key, writeWhole(path+".relay", []byte(relay))
}

// writeWhole replaces a file in one step: written over in place, a process ended in the middle left
// the machine's key cut off, and the machine had to be paired again.
func writeWhole(path string, data []byte) error {
	temporary := path + ".new"
	if err := os.WriteFile(temporary, data, 0o600); err != nil {
		return err
	}
	return os.Rename(temporary, path)
}

// relayRegion is the relay of one's own, or the nearest public one, chosen once: both ends have to
// meet at the same place, so it goes into the address.
func relayRegion(ctx context.Context, relay string) (*tailcfg.DERPRegion, error) {
	if relay != "" {
		return ParseRelay(relay)
	}
	if testRegion != nil {
		return testRegion, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	relays, err := tailcat.FetchDERPMap(ctx)
	if err != nil {
		return nil, fmt.Errorf("fetching the public relays: %w", err)
	}
	id, err := tailcat.PickBestRegion(ctx, relays)
	if err != nil {
		return nil, fmt.Errorf("choosing a public relay: %w", err)
	}
	return relays.Regions[id], nil
}

// testRegion stands in for the public relays in tests.
var testRegion *tailcfg.DERPRegion

func quiet(logf func(string, ...any)) func(string, ...any) {
	if logf != nil {
		return logf
	}
	return func(string, ...any) {}
}
