// Package dnstest provides loopback DNS fixtures for integration tests.
package dnstest

import (
	"fmt"
	"net"
	"testing"

	"github.com/miekg/dns"
)

// listenPair binds a UDP socket and a TCP listener on the same 127.0.0.1 port, and
// reports how many port numbers it had to step over to get one.
func listenPair() (net.PacketConn, net.Listener, int, error) {
	const maxTries = 100
	for try := range maxTries {
		pc, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			return nil, nil, try, err
		}
		ln, err := net.Listen("tcp", pc.LocalAddr().String())
		if err == nil {
			return pc, ln, try, nil
		}
		_ = pc.Close()
	}
	return nil, nil, maxTries, fmt.Errorf("no port free on both udp and tcp in %d tries", maxTries)
}

// ListenPair reserves the same loopback port on UDP and TCP. The caller owns both sockets.
func ListenPair(t *testing.T) (net.PacketConn, net.Listener) {
	t.Helper()
	pc, ln, _, err := listenPair()
	if err != nil {
		t.Fatal(err)
	}
	return pc, ln
}

// Serve runs a DNS handler on both transports until the test ends.
func Serve(t *testing.T, handler dns.HandlerFunc) string {
	t.Helper()
	pc, ln := ListenPair(t)
	for _, srv := range []*dns.Server{{PacketConn: pc}, {Listener: ln}} {
		ready := make(chan struct{})
		srv.NotifyStartedFunc = func() { close(ready) }
		srv.Handler = handler
		done := make(chan error, 1)
		go func() { done <- srv.ActivateAndServe() }()
		select {
		case <-ready:
		case err := <-done:
			t.Fatalf("start DNS fixture: %v", err)
		}
		t.Cleanup(func() {
			if err := srv.Shutdown(); err != nil {
				t.Error(err)
			}
			if err := <-done; err != nil {
				t.Error(err)
			}
		})
	}
	return pc.LocalAddr().String()
}
