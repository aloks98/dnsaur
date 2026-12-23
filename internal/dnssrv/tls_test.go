package dnssrv

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/netip"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/certtest"
	"github.com/miekg/dns"
)

// A DoT client's real address reaches the handler.
func TestDoTPreservesClientIdentity(t *testing.T) {
	cert, pool := certtest.For(t, "dot.test")

	const altAddr = "127.0.0.2"
	probeLn, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.ParseIP(altAddr)})
	if err != nil {
		t.Skipf("cannot bind a local address of %s on this host (%v); this test needs a second loopback address distinct from the server's to tell a correct ClientIP from a wrong-but-plausible one", altAddr, err)
	}
	_ = probeLn.Close()

	got := make(chan netip.Addr, 1)
	h := HandlerFunc(func(_ context.Context, req *Request) (*Response, error) {
		got <- req.ClientIP
		r := new(dns.Msg)
		r.SetReply(req.Msg)
		return &Response{Msg: r}, nil
	})

	srv := NewServer("127.0.0.1:0", h, WithTLS(&tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}))
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	c := &dns.Client{
		Net:       "tcp-tls",
		Timeout:   5 * time.Second,
		TLSConfig: &tls.Config{ServerName: "dot.test", RootCAs: pool, MinVersion: tls.VersionTLS12},
		// The distinct source address the assertion below keys on.
		Dialer: &net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(altAddr)}},
	}
	m := new(dns.Msg)
	m.SetQuestion("example.com.", dns.TypeA)
	if _, _, err := c.Exchange(m, srv.Addr()); err != nil {
		t.Fatalf("Exchange: %v", err)
	}

	want := netip.MustParseAddr(altAddr)
	select {
	case ip := <-got:
		if !ip.IsValid() {
			t.Fatal("the handler saw no client address at all")
		}
		if ip != want {
			t.Errorf("handler saw ClientIP %v, want %v (the address the client actually dialled from — the server is on 127.0.0.1, so this cannot be confused with the server's own address)", ip, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the handler never ran")
	}
}

// A TLS server binds TCP only. Binding UDP as well would occupy 853/udp for
// nothing, and DNS-over-TLS has no datagram form.
func TestDoTBindsNoUDPSocket(t *testing.T) {
	cert, _ := certtest.For(t, "dot.test")
	srv := NewServer("127.0.0.1:0", HandlerFunc(func(context.Context, *Request) (*Response, error) {
		return nil, nil
	}), WithTLS(&tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}))
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	// The same port must still be free on UDP.
	pc, err := net.ListenPacket("udp", srv.Addr())
	if err != nil {
		t.Fatalf("UDP port %s is occupied, so the TLS server bound a datagram socket it should not have: %v", srv.Addr(), err)
	}
	_ = pc.Close()
}

// A DoT client's connection is meant to be long-lived (RFC 7858 §3.4), and miekg's
// defaults are not: MaxTCPQueries 128 and an 8-second idle timeout.
func TestDoTHoldsAConnectionOpenForABurst(t *testing.T) {
	cert, pool := certtest.For(t, "dot.test")
	srv := NewServer("127.0.0.1:0", echoHandler(), WithTLS(&tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}))
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	if srv.tcp.MaxTCPQueries != -1 {
		t.Errorf("MaxTCPQueries = %d, want -1 (unlimited); 0 leaves miekg's default of 128", srv.tcp.MaxTCPQueries)
	}
	if srv.tcp.IdleTimeout == nil {
		t.Errorf("IdleTimeout is unset, so miekg's 8-second default governs an idle DoT connection")
	} else if got := srv.tcp.IdleTimeout(); got != encryptedIdleTimeout {
		t.Errorf("IdleTimeout() = %v, want %v", got, encryptedIdleTimeout)
	}

	c := &dns.Client{
		Net:       "tcp-tls",
		Timeout:   10 * time.Second,
		TLSConfig: &tls.Config{ServerName: "dot.test", RootCAs: pool, MinVersion: tls.VersionTLS12},
	}
	conn, err := c.Dial(srv.Addr())
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = conn.Close() }()

	const queries = 130
	for i := range queries {
		m := new(dns.Msg)
		m.SetQuestion(fmt.Sprintf("q%d.example.com.", i), dns.TypeA)
		if err := conn.WriteMsg(m); err != nil {
			t.Fatalf("query %d of %d: write: %v", i+1, queries, err)
		}
		r, err := conn.ReadMsg()
		if err != nil {
			t.Fatalf("query %d of %d: read: %v -- the server closed the connection mid-burst, which is what miekg's default MaxTCPQueries of 128 does", i+1, queries, err)
		}
		if r.Id != m.Id {
			t.Fatalf("query %d of %d: reply id = %d, want %d", i+1, queries, r.Id, m.Id)
		}
	}
}

// A DoT listener shut down immediately after Start really is gone: the address
// rebinds, and nothing answers on it.
func TestDoTShutdownRightAfterStartReleasesThePort(t *testing.T) {
	cert, _ := certtest.For(t, "dot.test")
	addr := freeLoopbackAddr(t)

	for i := range 50 {
		srv := NewServer(addr, HandlerFunc(func(context.Context, *Request) (*Response, error) {
			return nil, nil
		}), WithTLS(&tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}))
		if err := srv.Start(); err != nil {
			t.Fatalf("iteration %d: Start: %v", i, err)
		}
		// No pause: shutting down the instant Start returns is the whole
		// point.
		if err := srv.Shutdown(context.Background()); err != nil {
			t.Fatalf("iteration %d: Shutdown reported %v -- a listener that would not close must not be silent", i, err)
		}

		// Two independent assertions, because the failure has two faces.
		// The port must be free again...
		probe, err := net.Listen("tcp", addr)
		if err != nil {
			t.Fatalf("iteration %d: %s is still bound after Shutdown: %v", i, addr, err)
		}
		if err := probe.Close(); err != nil {
			t.Fatalf("iteration %d: closing the probe listener: %v", i, err)
		}
		// ...and nothing must still be accepting on it.
		conn, err := net.DialTimeout("tcp", addr, time.Second)
		if err == nil {
			_ = conn.Close()
			t.Fatalf("iteration %d: a connection to %s was accepted after Shutdown -- the listener is still serving", i, addr)
		}
	}
}

// freeLoopbackAddr names a loopback address that is free right now, by binding port
// 0 and releasing it.
func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("finding a free port: %v", err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatalf("closing the probe listener: %v", err)
	}
	return addr
}
