package dnssrv

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/certtest"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// startDoTServerForPadding brings up a DoT server with h as its handler, plus any
// extra opts (WithTSIGKeys, say) layered on top of WithTLS.
func startDoTServerForPadding(t *testing.T, h Handler, opts ...Option) (string, *x509.CertPool) {
	t.Helper()
	cert, pool := certtest.For(t, "pad.test")
	all := append([]Option{WithTLS(&tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	})}, opts...)
	s := NewServer("127.0.0.1:0", h, all...)
	if err := s.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		if err := s.Shutdown(context.Background()); err != nil {
			t.Logf("shutdown error: %v", err)
		}
	})
	return s.Addr(), pool
}

// dotClient dials the server startDoTServerForPadding started, trusting its
// certificate.
func dotClient(pool *x509.CertPool) *dns.Client {
	return &dns.Client{
		Net:       "tcp-tls",
		Timeout:   5 * time.Second,
		TLSConfig: &tls.Config{ServerName: "pad.test", RootCAs: pool, MinVersion: tls.VersionTLS12},
	}
}

// paddedQuery returns a query for name carrying an RFC 8467 §4.2 EDNS(0)
// Padding option, the same shape E1's client-side exchangers send.
func paddedQuery(t *testing.T, name string) *dns.Msg {
	t.Helper()
	m := query(name)
	if err := Pad(m, PaddingBlockQuery); err != nil {
		t.Fatalf("Pad: %v", err)
	}
	return m
}

func TestServePaddingDoTPadsPaddedQuery(t *testing.T) {
	addr, pool := startDoTServerForPadding(t, echoHandler())
	c := dotClient(pool)
	m := paddedQuery(t, "padded.example.")

	r, _, err := c.Exchange(m, addr)
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if !hasPadding(r) {
		t.Fatal("response carries no Padding option, even though the query did")
	}
	wire, err := r.Pack()
	if err != nil {
		t.Fatalf("Pack: %v", err)
	}
	if len(wire)%PaddingBlockResponse != 0 {
		t.Errorf("response wire length %d is not a multiple of %d", len(wire), PaddingBlockResponse)
	}
}

// Test 2: an unpadded query over DoT gets an unpadded response.
func TestServePaddingDoTLeavesUnpaddedQueryUnpadded(t *testing.T) {
	addr, pool := startDoTServerForPadding(t, echoHandler())
	c := dotClient(pool)
	m := query("unpadded.example.")
	m.SetEdns0(1232, false) // EDNS, but deliberately no Padding option

	r, _, err := c.Exchange(m, addr)
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if hasPadding(r) {
		t.Error("response carries a Padding option even though the query never asked for one")
	}
}

// Test 3: a padded query over plain TCP gets an unpadded response.
func TestServePaddingPlainTCPNeverPads(t *testing.T) {
	s := NewServer("127.0.0.1:0", echoHandler())
	if err := s.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		if err := s.Shutdown(context.Background()); err != nil {
			t.Logf("shutdown error: %v", err)
		}
	})

	c := &dns.Client{Net: "tcp", Timeout: 5 * time.Second}
	m := paddedQuery(t, "plaintext.example.")

	r, _, err := c.Exchange(m, s.Addr())
	if err != nil {
		t.Fatalf("Exchange: %v", err)
	}
	if hasPadding(r) {
		t.Error("a plaintext reply came back padded -- an observer already sees the name on this transport, so padding it only wastes bytes, and this happening at all means the encrypted-only check was lost")
	}
}

// Test 4: a signed, padded query over DoT still verifies.
func TestServePaddingSignedDoTStillVerifies(t *testing.T) {
	const keyName = "pad.e412.in."
	keys := newFakeKeys(store.TSIGKey{
		Name: keyName, Algorithm: dns.HmacSHA256, Secret: goodSecret,
	})
	addr, pool := startDoTServerForPadding(t, echoHandler(), WithTSIGKeys(keys))
	c := dotClient(pool)
	c.TsigSecret = map[string]string{keyName: goodSecret}

	m := paddedQuery(t, "signed.example.")
	m.SetTsig(keyName, dns.HmacSHA256, 300, time.Now().Unix())

	r, _, err := c.Exchange(m, addr)
	if err != nil {
		t.Fatalf("Exchange: %v (a verification failure here means padding disturbed something TSIG signing needed)", err)
	}
	if r.IsTsig() == nil {
		t.Fatal("reply carried no TSIG; a signed, verified query must get a signed answer")
	}
	if !hasPadding(r) {
		t.Error("reply carries no Padding option, even though the query did")
	}
}

func TestServePaddingDoHPadsPaddedQuery(t *testing.T) {
	cert, pool := certtest.For(t, "doh.test")
	srv := startDoHServer(t, echoHandler(), cert)
	client := dohHTTPClient(pool, "doh.test", nil)

	m := paddedQuery(t, "padded.example.")
	status, _, body := dohPost(t, client, srv.Addr(), packMsg(t, m))
	if status != 200 {
		t.Fatalf("POST returned %d, want 200", status)
	}
	if len(body)%PaddingBlockResponse != 0 {
		t.Errorf("response is %d bytes, not a multiple of %d", len(body), PaddingBlockResponse)
	}

	r := new(dns.Msg)
	if err := r.Unpack(body); err != nil {
		t.Fatalf("unpacking the response: %v", err)
	}
	if !hasPadding(r) {
		t.Error("response carries no Padding option, even though the query did")
	}
}

// Test 6: an unpadded query over DoH gets an unpadded response.
func TestServePaddingDoHLeavesUnpaddedQueryUnpadded(t *testing.T) {
	cert, pool := certtest.For(t, "doh.test")
	srv := startDoHServer(t, echoHandler(), cert)
	client := dohHTTPClient(pool, "doh.test", nil)

	m := query("unpadded.example.")
	m.SetEdns0(1232, false) // EDNS, but deliberately no Padding option
	status, _, body := dohPost(t, client, srv.Addr(), packMsg(t, m))
	if status != 200 {
		t.Fatalf("POST returned %d, want 200", status)
	}

	r := new(dns.Msg)
	if err := r.Unpack(body); err != nil {
		t.Fatalf("unpacking the response: %v", err)
	}
	if hasPadding(r) {
		t.Error("response carries a Padding option even though the query never asked for one")
	}
}
