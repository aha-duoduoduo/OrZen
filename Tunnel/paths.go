package tunnel

// How a forward finds out which way its path goes and whether it can be trusted: checks every so
// often, the direct path's loss measured, and the decisions they lead to. The forward itself, its
// port, client and connections, is forward.go.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/tailscale/tailcat"
)

// What a measurement does. A direct path through a proxy carrying UDP without retransmission can
// answer pings and lose a quarter of its full-size packets, at any rate: docs/connection.md.
const (
	probePackets = 40
	probeSpacing = 10 * time.Millisecond
	probeWait    = 1500 * time.Millisecond
	lossyPercent = 8
	// One clean measurement can be luck: 40 packets at 15% loss come back this well about one time
	// in seven. A path counts as good after this many, and is looked at again now and then.
	cleanToTrust   = 3
	measureAgain   = 10 * time.Minute
	checkInterval  = 15 * time.Second
	settleInterval = 2 * time.Second
	settleChecks   = 6
	failuresToDrop = 3
	// Two checks of a direct path failing within this long send the forwards to the relay.
	outageWindow = 10 * time.Minute
	// Data through the tunnel this recently keeps a forward whose checks fail.
	busyWindow = 30 * time.Second
)

// monitor checks the path every so often: it reports it, replaces a client that stopped answering
// (the server may have restarted), and measures a direct path until it can be trusted on this
// network, then again now and then.
func (f *forward) monitor(ctx context.Context) {
	failures, checks := 0, 0
	measuredEpoch, clean := -1, 0
	var measuredAt, directFailedAt time.Time
	failedEpoch := -1
	lastPath := ""
	for ctx.Err() == nil {
		path, rtt, err := f.check(ctx)
		switch {
		case err != nil && ctx.Err() == nil:
			// A check waits behind what the tunnel carries: busy with a download, its pings came
			// back late three times in a row and the client was replaced, cutting the download
			// ("terminated", US updating at 100 KB/s over the relay, 2026-11-25). Data still
			// coming says the tunnel works.
			if !f.carrying() {
				failures++
			}
			// A direct path that stops answering for a while, again and again, is one a proxy
			// carries with its loss in bursts (HK to the Mac behind the router, 2026-11-17: ten
			// seconds gone every forty, a download crawling for minutes). The loss measurement, a
			// moment now and then, falls in the quiet between and passes it.
			// Not while data comes either: going to the relay starts every client over and cuts
			// what they carry. Nor across a network change: the last failure was on another one.
			if lastPath == "direct" && !f.carrying() {
				m := f.manager
				m.mu.Lock()
				epoch := m.epoch
				m.mu.Unlock()
				if !directFailedAt.IsZero() && failedEpoch == epoch && time.Since(directFailedAt) < outageWindow {
					m.useRelay(epoch, "stopped answering twice")
				}
				directFailedAt, failedEpoch = time.Now(), epoch
			}
			f.note(func(s *Status) { s.Error = err.Error(); s.Path = ""; s.RTTMs = 0 })
			if failures >= failuresToDrop {
				failures = 0
				f.manager.note("%s not answering: %v", label(f.address), err)
				f.note(func(s *Status) { s.State = "connecting" })
				f.replaceClient()
			}
		case err == nil:
			failures = 0
			lastPath = path
			f.note(func(s *Status) {
				s.State, s.Path, s.RTTMs, s.Error = "connected", path, rtt, ""
				if path != "direct" {
					s.Loss = nil
				}
			})
			m := f.manager
			m.mu.Lock()
			epoch, auto := m.epoch, m.mode == Auto && !m.relayed
			m.mu.Unlock()
			if epoch != measuredEpoch {
				measuredEpoch, clean = epoch, 0
			}
			client := f.currentClient()
			if client != nil && path == "direct" && auto && (clean < cleanToTrust || time.Since(measuredAt) > measureAgain) {
				loss, err := m.measure(ctx, client)
				if err == nil && loss >= lossyPercent {
					// Once may be a burst on a good network: the same again decides.
					loss, err = m.measure(ctx, client)
				}
				if err == nil {
					measuredAt = time.Now()
					f.note(func(s *Status) { s.Loss = &loss })
					if loss >= lossyPercent {
						m.useRelay(epoch, fmt.Sprintf("lost %d%%", loss))
					} else {
						clean++
					}
				}
			}
		}
		checks++
		wait := checkInterval
		if checks <= settleChecks {
			wait = settleInterval
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		case <-f.wake:
			checks, failures = 0, 0
		}
	}
}

// check asks which way a ping goes now.
func (f *forward) check(ctx context.Context) (path string, rttMs int, err error) {
	client := f.currentClient()
	if client == nil {
		return "", 0, errors.New("closed")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return f.manager.ping(ctx, client)
}

func discoPing(ctx context.Context, client *tailcat.Client) (path string, rttMs int, err error) {
	result, err := client.DiscoPing(ctx)
	if err != nil {
		return "", 0, err
	}
	if result.Err != "" {
		return "", 0, errors.New(result.Err)
	}
	path = "direct"
	if result.DERPRegionID != 0 {
		path = "relay"
	}
	return path, int(result.LatencySeconds * 1000), nil
}

// measureLoss sends full-size packets through the tunnel to the far end's echo and counts what
// comes back. The rate does not matter: what it looks for loses the same share at any.
func measureLoss(ctx context.Context, client *tailcat.Client) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	c, err := client.DialUDPPort(ctx, EchoPort)
	if err != nil {
		return 0, err
	}
	defer c.Close()
	received := make(chan int, 1)
	go func() {
		buffer := make([]byte, tailcat.MaxUDPPayload)
		seen := map[byte]bool{}
		for {
			c.SetReadDeadline(time.Now().Add(probeWait))
			n, err := c.Read(buffer)
			if err != nil {
				received <- len(seen)
				return
			}
			if n > 0 {
				seen[buffer[0]] = true
			}
		}
	}()
	packet := make([]byte, tailcat.MaxUDPPayload)
	for i := 0; i < probePackets; i++ {
		packet[0] = byte(i)
		if _, err := c.Write(packet); err != nil {
			return 0, err
		}
		time.Sleep(probeSpacing)
	}
	got := <-received
	return 100 * (probePackets - got) / probePackets, nil
}
