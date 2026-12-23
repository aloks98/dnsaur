package upstream

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/miekg/dns"
)

const (
	// idleConnTimeout is how long a pooled connection may sit unused before it is
	// discarded rather than handed out.
	idleConnTimeout = 30 * time.Second
	// maxIdleConns limits idle connections only. Active queries can open more.
	maxIdleConns = 4
)

// dotExchanger is DNS over TLS (RFC 7858) with a small connection pool.
type dotExchanger struct {
	addr        string
	client      *dns.Client
	idleTimeout time.Duration
	maxIdle     int

	mu     sync.Mutex
	idle   []idleConn
	closed bool
}

type idleConn struct {
	c    *dns.Conn
	last time.Time
}

// newDoTExchanger builds the transport for u. roots is the certificate pool to
// verify against; nil means the system roots, which is what production passes.
func newDoTExchanger(u Upstream, timeout time.Duration, roots *x509.CertPool) *dotExchanger {
	return &dotExchanger{
		addr: u.Addr,
		client: &dns.Client{
			Net:     "tcp-tls",
			Timeout: timeout,
			TLSConfig: &tls.Config{
				// The certificate is checked against the name the operator
				// configured, while the connection goes to the address they
				// configured.
				ServerName: u.VerifyName,
				RootCAs:    roots,
				MinVersion: tls.VersionTLS12,
			},
		},
		idleTimeout: idleConnTimeout,
		maxIdle:     maxIdleConns,
	}
}

func (e *dotExchanger) Exchange(ctx context.Context, m *dns.Msg) (*dns.Msg, error) {
	if err := dnssrv.Pad(m, dnssrv.PaddingBlockQuery); err != nil {
		return nil, err
	}
	if c := e.get(); c != nil {
		r, _, err := e.client.ExchangeWithConnContext(ctx, m, c)
		if err == nil {
			e.put(c)
			dnssrv.StripPadding(r)
			return r, nil
		}
		_ = c.Close()
		// A pooled connection failing is expected: a DoT server may close an idle
		// connection at any time (RFC 7858 §3.4).
		if ctx.Err() != nil {
			// The caller gave up — under the race strategy the losers are
			// cancelled — so this was not the connection's fault and there
			// is nothing to retry for.
			return nil, err
		}
	}
	c, err := e.client.DialContext(ctx, e.addr)
	if err != nil {
		return nil, err
	}
	r, _, err := e.client.ExchangeWithConnContext(ctx, m, c)
	if err != nil {
		// Already fresh: this is a real failure, not a stale connection.
		_ = c.Close()
		return nil, err
	}
	e.put(c)
	dnssrv.StripPadding(r)
	return r, nil
}

// get takes a usable connection from the pool, or nil.
func (e *dotExchanger) get() *dns.Conn {
	e.mu.Lock()
	now := time.Now()
	var found *dns.Conn
	var expired []*dns.Conn
	for len(e.idle) > 0 {
		last := e.idle[len(e.idle)-1]
		e.idle = e.idle[:len(e.idle)-1]
		if now.Sub(last.last) > e.idleTimeout {
			expired = append(expired, last.c)
			continue
		}
		found = last.c
		break
	}
	e.mu.Unlock()
	for _, c := range expired {
		_ = c.Close()
	}
	return found
}

// put returns a connection to the pool, or closes it if the pool is full or
// the exchanger has been closed.
func (e *dotExchanger) put(c *dns.Conn) {
	e.mu.Lock()
	if e.closed || len(e.idle) >= e.maxIdle {
		e.mu.Unlock()
		_ = c.Close()
		return
	}
	e.idle = append(e.idle, idleConn{c: c, last: time.Now()})
	e.mu.Unlock()
}

// Close releases every pooled connection.
func (e *dotExchanger) Close() error {
	e.mu.Lock()
	conns := e.idle
	e.idle, e.closed = nil, true
	e.mu.Unlock()
	for _, ic := range conns {
		_ = ic.c.Close()
	}
	return nil
}
