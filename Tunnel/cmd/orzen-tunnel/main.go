// orzen-tunnel runs beside a Host, or anywhere a forward is wanted without the app:
//
//	orzen-tunnel serve --dir DIR --target 127.0.0.1:8765 [--relay host:port] [--relay-only] [--exit-with-stdin]
//	orzen-tunnel forward --address ADDRESS [--relay-only]
//
// It writes one JSON object per line on stdout: what it is listening on, then its status.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	tunnel "github.com/aha-duoduoduo/OrZen/Tunnel"
)

func main() {
	if len(os.Args) < 2 {
		fail("usage: orzen-tunnel serve|forward [flags]")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch os.Args[1] {
	case "serve":
		serve(ctx, os.Args[2:])
	case "forward":
		forward(ctx, os.Args[2:])
	default:
		fail("unknown command " + os.Args[1])
	}
}

func serve(ctx context.Context, args []string) {
	flags := flag.NewFlagSet("serve", flag.ExitOnError)
	dir := flags.String("dir", "", "where the key is kept")
	target := flags.String("target", "127.0.0.1:8765", "the Host's own address")
	relay := flags.String("relay", "", "a relay of one's own: host[:port][?cert=…&stun=port]")
	relayOnly := flags.Bool("relay-only", false, "never use a direct path")
	exitWithStdin := flags.Bool("exit-with-stdin", false, "stop when stdin closes, which is when the Host that started it is gone")
	flags.Parse(args)
	if *exitWithStdin {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		defer cancel()
		go func() {
			io.Copy(io.Discard, os.Stdin)
			cancel()
		}()
	}
	if *dir == "" {
		fail("--dir is required")
	}
	server, err := tunnel.Serve(ctx, tunnel.ServeOptions{Dir: *dir, Target: *target, Relay: *relay, RelayOnly: *relayOnly})
	if err != nil {
		fail(err.Error())
	}
	defer server.Close()
	emit(map[string]any{"event": "serving", "address": server.Address()})
	<-ctx.Done()
}

func forward(ctx context.Context, args []string) {
	flags := flag.NewFlagSet("forward", flag.ExitOnError)
	address := flags.String("address", "", "the Host's Tailcat address")
	relayOnly := flags.Bool("relay-only", false, "never use a direct path")
	flags.Parse(args)
	mode := tunnel.Auto
	if *relayOnly {
		mode = tunnel.Relay
	}
	manager := tunnel.NewManager(mode, nil)
	defer manager.CloseAll()
	status, err := manager.Open(*address)
	if err != nil {
		fail(err.Error())
	}
	emit(map[string]any{"event": "listening", "port": status.Port})
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if status, ok := manager.Status(*address); ok {
				emit(map[string]any{"event": "status", "status": status})
			}
		}
	}
}

func emit(value any) {
	data, _ := json.Marshal(value)
	fmt.Println(string(data))
}

func fail(message string) {
	emit(map[string]any{"event": "failed", "error": message})
	os.Exit(1)
}
