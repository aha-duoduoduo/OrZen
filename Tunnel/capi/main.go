// The tunnel's forwards for the apps, as a C library: `go build -buildmode=c-archive`. Calls take
// and return JSON text the caller frees with OZTunnelFree, and may block for a moment, so the app
// calls them off its main thread.
package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"encoding/json"
	"sync"
	"unsafe"

	tunnel "github.com/aha-duoduoduo/OrZen/Tunnel"
)

var (
	once    sync.Once
	manager *tunnel.Manager
)

func shared() *tunnel.Manager {
	once.Do(func() { manager = tunnel.NewManager(tunnel.Auto, nil) })
	return manager
}

func answer(status tunnel.Status, err error) *C.char {
	if err != nil {
		data, _ := json.Marshal(map[string]string{"error": err.Error()})
		return C.CString(string(data))
	}
	return C.CString(tunnel.StatusJSON(status))
}

// OZTunnelKeepJournal says where to write what happens, without addresses.
//
//export OZTunnelKeepJournal
func OZTunnelKeepJournal(path *C.char) { shared().KeepJournal(C.GoString(path)) }

//export OZTunnelOpen
func OZTunnelOpen(address *C.char) *C.char {
	return answer(shared().Open(C.GoString(address)))
}

//export OZTunnelStatus
func OZTunnelStatus(address *C.char) *C.char {
	status, ok := shared().Status(C.GoString(address))
	if !ok {
		return nil
	}
	return answer(status, nil)
}

//export OZTunnelNetworkChanged
func OZTunnelNetworkChanged() { shared().NetworkChanged() }

// OZTunnelSetRelayOnly chooses between measuring direct paths and never using one.
//
//export OZTunnelSetRelayOnly
func OZTunnelSetRelayOnly(on C.int) {
	mode := tunnel.Auto
	if on != 0 {
		mode = tunnel.Relay
	}
	shared().SetMode(mode)
}

//export OZTunnelFree
func OZTunnelFree(text *C.char) { C.free(unsafe.Pointer(text)) }

func main() {}
