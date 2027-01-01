package upstream

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/miekg/dns"
)

const dohContentType = "application/dns-message"

// dohExchanger is DNS over HTTPS (RFC 8484), POST only.
type dohExchanger struct {
	url    string
	client *http.Client
}

// newDoHExchanger builds the transport for u.
func newDoHExchanger(u Upstream, timeout time.Duration, roots *x509.CertPool) *dohExchanger {
	dialer := &net.Dialer{Timeout: timeout}
	// The URL keeps a non-default port so the Host header matches what the
	// operator configured; on 443 it is omitted, as it would be in a browser.
	host := u.VerifyName
	if _, port, err := net.SplitHostPort(u.Addr); err == nil && port != defaultDoHPort {
		host = net.JoinHostPort(u.VerifyName, port)
	}
	return &dohExchanger{
		url: "https://" + host + u.Path,
		client: &http.Client{
			Timeout: timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
			Transport: &http.Transport{
				ForceAttemptHTTP2:   true,
				MaxIdleConnsPerHost: maxIdleConns,
				IdleConnTimeout:     idleConnTimeout,
				TLSClientConfig: &tls.Config{
					RootCAs:    roots, // nil = the system roots
					MinVersion: tls.VersionTLS12,
				},
				DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
					// Dial the configured IP directly to avoid resolving the
					// upstream's own hostname.
					return dialer.DialContext(ctx, network, u.Addr)
				},
			},
		},
	}
}

func (e *dohExchanger) Exchange(ctx context.Context, m *dns.Msg) (*dns.Msg, error) {
	if len(m.Question) != 1 {
		return nil, fmt.Errorf("doh: expected one question")
	}
	if err := dnssrv.Pad(m, dnssrv.PaddingBlockQuery); err != nil {
		return nil, err
	}
	// RFC 8484 §4.1: the ID carries no meaning over HTTP, and a constant zero makes
	// responses cacheable by the HTTP layer.
	id := m.Id
	m.Id = 0
	wire, err := m.Pack()
	m.Id = id
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.url, bytes.NewReader(wire))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", dohContentType)
	req.Header.Set("Accept", dohContentType)
	resp, err := e.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		// Drain small error bodies for connection reuse while bounding reads from
		// the upstream.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, dns.MaxMsgSize))
		if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode/100 == 3 {
			// CheckRedirect stopped here deliberately, so the status alone would say
			// nothing an operator could act on.
			return nil, fmt.Errorf("doh %s: %s, not followed, to %q", e.url, resp.Status, loc)
		}
		return nil, fmt.Errorf("doh %s: %s", e.url, resp.Status)
	}
	mediaType, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || mediaType != dohContentType {
		return nil, fmt.Errorf("doh: expected %s response", dohContentType)
	}
	// One extra byte distinguishes a maximum-size message from a valid prefix.
	body, err := io.ReadAll(io.LimitReader(resp.Body, dns.MaxMsgSize+1))
	if err != nil {
		return nil, err
	}
	if len(body) > dns.MaxMsgSize {
		return nil, fmt.Errorf("doh: response exceeds %d bytes", dns.MaxMsgSize)
	}
	r := new(dns.Msg)
	if err := r.Unpack(body); err != nil {
		return nil, fmt.Errorf("doh: invalid DNS response: %w", err)
	}
	if !r.Response || r.Opcode != m.Opcode || r.Id != 0 {
		return nil, fmt.Errorf("doh: mismatched response header")
	}
	q := m.Question[0]
	if len(r.Question) != 1 || r.Question[0].Qtype != q.Qtype || r.Question[0].Qclass != q.Qclass ||
		dns.CanonicalName(r.Question[0].Name) != dns.CanonicalName(q.Name) {
		return nil, fmt.Errorf("doh: mismatched response question")
	}
	r.Question[0] = q
	r.Id = id
	dnssrv.StripPadding(r)
	return r, nil
}

// Close releases the transport's idle connections.
func (e *dohExchanger) Close() error {
	e.client.CloseIdleConnections()
	return nil
}
