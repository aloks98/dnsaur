package app

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/certtest"
	"github.com/miekg/dns"
)

// testCertName is the subject/DNS name every certificate minted in this
// file carries, and the ServerName every test client verifies against.
const testCertName = "dot.test"

func writeCert(t *testing.T, dir, name string, cert tls.Certificate) (certPath, keyPath string) {
	t.Helper()
	certPath = filepath.Join(dir, name+".crt")
	keyPath = filepath.Join(dir, name+".key")
	if err := os.WriteFile(certPath, certtest.EncodeCert(cert), 0o600); err != nil {
		t.Fatalf("writing the certificate: %v", err)
	}
	if err := os.WriteFile(keyPath, certtest.EncodeKey(t, cert), 0o600); err != nil {
		t.Fatalf("writing the key: %v", err)
	}
	return certPath, keyPath
}

func freeTCPAddr(t *testing.T) string {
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

func newServingTestApp(t *testing.T) (a *App, pool *x509.CertPool, certPath, keyPath string) {
	t.Helper()
	pub := mockDNS(t, answerA("5.6.7.8"))
	a = newTestApp(t, withUpstreams(pub))
	cert, pool := certtest.For(t, testCertName)
	certPath, keyPath = writeCert(t, t.TempDir(), "c", cert)
	return a, pool, certPath, keyPath
}

// setInternal is Settings().SetInternal with the test's Fatal wired in.
func setInternal(t *testing.T, a *App, key, value string) {
	t.Helper()
	if err := a.Store().Settings().SetInternal(context.Background(), key, value); err != nil {
		t.Fatalf("SetInternal(%s, %s): %v", key, value, err)
	}
}

// enableDoT points serve.tls.cert/key at certPath/keyPath, sets
// serve.dot.listen to addr, flips serve.dot.enabled to true, and reconciles.
func enableDoT(t *testing.T, a *App, certPath, keyPath, addr string) {
	t.Helper()
	setInternal(t, a, "serve.tls.cert", certPath)
	setInternal(t, a, "serve.tls.key", keyPath)
	setInternal(t, a, "serve.dot.listen", addr)
	setInternal(t, a, "serve.dot.enabled", "true")
	a.applySettings(context.Background())
}

// enableDoH is enableDoT's DoH counterpart.
func enableDoH(t *testing.T, a *App, certPath, keyPath, addr string) {
	t.Helper()
	setInternal(t, a, "serve.tls.cert", certPath)
	setInternal(t, a, "serve.tls.key", keyPath)
	setInternal(t, a, "serve.doh.listen", addr)
	setInternal(t, a, "serve.doh.enabled", "true")
	a.applySettings(context.Background())
}

// dotClient builds a dns.Client speaking DNS-over-TLS against a server
// presenting a certificate for testCertName, trusted via pool.
func dotClient(pool *x509.CertPool) *dns.Client {
	return &dns.Client{
		Net:       "tcp-tls",
		Timeout:   5 * time.Second,
		TLSConfig: &tls.Config{ServerName: testCertName, RootCAs: pool, MinVersion: tls.VersionTLS12},
	}
}

// askOverDoT sends one query for name to addr over a fresh DoT connection
// and fails the test unless it gets a real answer back.
func askOverDoT(t *testing.T, pool *x509.CertPool, addr, name string) {
	t.Helper()
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	r, _, err := dotClient(pool).Exchange(m, addr)
	if err != nil {
		t.Fatalf("Exchange over DoT (%s): %v", name, err)
	}
	if len(r.Answer) == 0 {
		t.Fatalf("no answer for %s over DoT, rcode %s", name, dns.RcodeToString[r.Rcode])
	}
}

func TestServingEnablingDoTStartsAListener(t *testing.T) {
	a, pool, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr)

	status := a.ServingStatus().DoT
	if !status.Enabled || !status.Listening {
		t.Fatalf("DoT state = %+v, want enabled and listening", status)
	}
	if status.Err != "" {
		t.Errorf("DoT.Err = %q, want empty", status.Err)
	}
	if status.Addr == "" {
		t.Fatal("DoT.Addr is empty while Listening is true")
	}

	askOverDoT(t, pool, status.Addr, "example.com")
}

func TestServingTogglingDoHLeavesALiveDoTConnectionWorking(t *testing.T) {
	ctx := context.Background()
	a, pool, certPath, keyPath := newServingTestApp(t)
	dotAddr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, dotAddr)
	before := a.ServingStatus().DoT
	if !before.Listening {
		t.Fatalf("precondition: DoT not listening: %+v", before)
	}

	client := dotClient(pool)
	conn, err := client.DialContext(ctx, before.Addr)
	if err != nil {
		t.Fatalf("DialContext: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	askOnConn := func(name string) {
		t.Helper()
		m := new(dns.Msg)
		m.SetQuestion(dns.Fqdn(name), dns.TypeA)
		r, _, err := client.ExchangeWithConnContext(ctx, m, conn)
		if err != nil {
			t.Fatalf("ExchangeWithConnContext(%s): %v", name, err)
		}
		if len(r.Answer) == 0 {
			t.Fatalf("no answer for %s, rcode %s", name, dns.RcodeToString[r.Rcode])
		}
	}
	// Proves the connection is genuinely usable before DoH ever enters the
	// picture, so a failure below is attributable to what happens next.
	askOnConn("before.example")

	dohAddr := freeTCPAddr(t)
	enableDoH(t, a, certPath, keyPath, dohAddr)

	dohStatus := a.ServingStatus().DoH
	if !dohStatus.Listening || dohStatus.Err != "" {
		t.Fatalf("DoH did not come up: %+v", dohStatus)
	}
	dotStatus := a.ServingStatus().DoT
	if !dotStatus.Listening || dotStatus.Addr != before.Addr {
		t.Fatalf("DoT state changed by enabling DoH: before %+v, after %+v", before, dotStatus)
	}

	// The load-bearing assertion: the connection opened before DoH existed
	// still answers on the far side of that settings change.
	askOnConn("after.example")
}

func TestServingDisablingStopsTheListener(t *testing.T) {
	ctx := context.Background()
	a, _, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr)
	if !a.ServingStatus().DoT.Listening {
		t.Fatal("precondition: DoT never started")
	}

	setInternal(t, a, "serve.dot.enabled", "false")
	a.applySettings(ctx)

	status := a.ServingStatus().DoT
	if status.Enabled || status.Listening {
		t.Fatalf("DoT state after disabling = %+v, want disabled and not listening", status)
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("port %s is still occupied after disabling DoT: %v", addr, err)
	}
	_ = ln.Close()
}

// Test 4: a bind failure — the ordinary "the port is already in use" kind — is
// recorded in servingState rather than merely logged.
func TestServingBindFailureIsRecorded(t *testing.T) {
	a, _, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	occupied, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("occupying %s: %v", addr, err)
	}
	t.Cleanup(func() { _ = occupied.Close() })

	enableDoT(t, a, certPath, keyPath, addr)

	status := a.ServingStatus().DoT
	if status.Listening {
		t.Fatal("DoT reports Listening against an address something else already occupies")
	}
	if status.Err == "" {
		t.Error("DoT.Err is empty; a bind failure must be recorded, not just logged")
	}
	if !status.Enabled {
		t.Error("DoT.Enabled is false; the setting still says true even though the bind failed — intent and reality must both be visible")
	}
	if status.Addr != addr {
		t.Errorf("DoT.Addr = %q after a failed bind, want %q — the address is what makes the error actionable", status.Addr, addr)
	}
}

// Test 5: an address change is a real move.
func TestServingAddressChangeMovesTheListener(t *testing.T) {
	ctx := context.Background()
	a, pool, certPath, keyPath := newServingTestApp(t)
	addr1 := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr1)
	if got := a.ServingStatus().DoT; !got.Listening || got.Addr != addr1 {
		t.Fatalf("precondition: DoT = %+v, want listening on %s", got, addr1)
	}

	addr2 := freeTCPAddr(t)
	setInternal(t, a, "serve.dot.listen", addr2)
	a.applySettings(ctx)

	status := a.ServingStatus().DoT
	if !status.Listening || status.Addr != addr2 {
		t.Fatalf("after the address change, DoT = %+v, want listening on %s", status, addr2)
	}

	ln, err := net.Listen("tcp", addr1)
	if err != nil {
		t.Fatalf("the old address %s is still occupied after the move: %v", addr1, err)
	}
	_ = ln.Close()

	askOverDoT(t, pool, addr2, "example.com")
}

// Test 6: a settings write with nothing to do with serving must disturb neither
// listener.
func TestServingUnrelatedSettingsWriteDisturbsNeitherListener(t *testing.T) {
	ctx := context.Background()
	a, pool, certPath, keyPath := newServingTestApp(t)

	dotAddr := freeTCPAddr(t)
	enableDoT(t, a, certPath, keyPath, dotAddr)
	dohAddr := freeTCPAddr(t)
	enableDoH(t, a, certPath, keyPath, dohAddr)

	before := a.ServingStatus()
	if !before.DoT.Listening || !before.DoH.Listening {
		t.Fatalf("precondition: DoT/DoH = %+v / %+v, want both listening", before.DoT, before.DoH)
	}

	client := dotClient(pool)
	conn, err := client.DialContext(ctx, before.DoT.Addr)
	if err != nil {
		t.Fatalf("DialContext: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	// A setting with nothing to do with serving at all.
	setInternal(t, a, "blocking.mode", "nxdomain")
	a.applySettings(ctx)

	after := a.ServingStatus()
	if after.DoT != before.DoT {
		t.Errorf("DoT state changed from an unrelated settings write: before %+v, after %+v", before.DoT, after.DoT)
	}
	if after.DoH != before.DoH {
		t.Errorf("DoH state changed from an unrelated settings write: before %+v, after %+v", before.DoH, after.DoH)
	}

	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn("still-alive.example"), dns.TypeA)
	if _, _, err := client.ExchangeWithConnContext(ctx, m, conn); err != nil {
		t.Fatalf("the DoT connection opened before the unrelated write no longer answers: %v", err)
	}
}

func TestServingUnreadableCertificateReportsAndLeavesPortFree(t *testing.T) {
	a, _, _, _ := newServingTestApp(t)
	addr := freeTCPAddr(t)
	dir := t.TempDir()

	// Absolute paths — satisfying the API's own grammar for serve.tls.* — naming
	// files that simply do not exist.
	setInternal(t, a, "serve.tls.cert", filepath.Join(dir, "missing.crt"))
	setInternal(t, a, "serve.tls.key", filepath.Join(dir, "missing.key"))
	setInternal(t, a, "serve.dot.listen", addr)
	setInternal(t, a, "serve.dot.enabled", "true")
	a.applySettings(context.Background())

	status := a.ServingStatus().DoT
	if status.Listening {
		t.Fatal("DoT reports Listening with no certificate files on disk at all")
	}
	if status.Err == "" {
		t.Error("DoT.Err is empty; a certificate that never loads must be reported like any other bind-time failure")
	}
	if !status.Enabled {
		t.Error("DoT.Enabled is false; the setting still says true even though the certificate could not be loaded")
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("port %s is occupied even though the certificate never loaded and the socket should never have been bound: %v", addr, err)
	}
	_ = ln.Close()
}

// Rule 3, direction 2: a certificate deleted out from under an already-running
// listener must not take the listener down.
func TestServingCertificateDeletedUnderARunningListenerLeavesItServing(t *testing.T) {
	a, pool, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr)
	if !a.ServingStatus().DoT.Listening {
		t.Fatal("precondition: DoT never started")
	}

	if err := os.Remove(certPath); err != nil {
		t.Fatalf("removing the certificate: %v", err)
	}
	if err := os.Remove(keyPath); err != nil {
		t.Fatalf("removing the key: %v", err)
	}

	setInternal(t, a, "blocking.mode", "nxdomain")
	a.applySettings(context.Background())

	status := a.ServingStatus().DoT
	if !status.Listening || status.Err != "" {
		t.Fatalf("DoT = %+v after its certificate files were deleted; want it left running, untouched", status)
	}

	askOverDoT(t, pool, status.Addr, "still-alive.example")
}

// --- Fix round 1: cert-path change detection and settings-read safety -----

func TestServingCertificatePathChangeRestartsTheListener(t *testing.T) {
	a, pool1, certPath1, keyPath1 := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath1, keyPath1, addr)
	before := a.ServingStatus().DoT
	if !before.Listening {
		t.Fatal("precondition: DoT never started")
	}
	askOverDoT(t, pool1, before.Addr, "example.com")

	const secondCertName = "dot2.test"
	cert2, pool2 := certtest.For(t, secondCertName)
	certPath2, keyPath2 := writeCert(t, t.TempDir(), "c2", cert2)

	setInternal(t, a, "serve.tls.cert", certPath2)
	setInternal(t, a, "serve.tls.key", keyPath2)
	a.applySettings(context.Background())

	after := a.ServingStatus().DoT
	if !after.Listening {
		t.Fatalf("DoT = %+v after a certificate path change, want still listening", after)
	}
	if after.Addr != before.Addr {
		t.Fatalf("DoT moved address (%s -> %s) from a certificate-only change; only the certificate changed", before.Addr, after.Addr)
	}

	client := &dns.Client{
		Net: "tcp-tls", Timeout: 5 * time.Second,
		TLSConfig: &tls.Config{ServerName: secondCertName, RootCAs: pool2, MinVersion: tls.VersionTLS12},
	}
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn("example.com"), dns.TypeA)
	if _, _, err := client.Exchange(m, after.Addr); err != nil {
		t.Fatalf("Exchange against the new certificate: %v", err)
	}
}

// A settings-store read failure must not read as "the operator disabled encrypted
// DNS".
func TestServingSettingsReadFailureLeavesListenersUntouched(t *testing.T) {
	a, pool, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr)
	before := a.ServingStatus()
	if !before.DoT.Listening {
		t.Fatal("precondition: DoT never started")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	a.reconcileServing(ctx)

	after := a.ServingStatus()
	if after != before {
		t.Errorf("servingState changed from a failed settings read: before %+v, after %+v", before, after)
	}
	if !after.DoT.Listening {
		t.Fatal("DoT was torn down by a settings read failure")
	}

	// The listener itself must still be genuinely alive, not merely
	// unreported-on.
	askOverDoT(t, pool, before.DoT.Addr, "still-alive.example")
}

func TestServingCertProviderForSharesOneInstancePerPathPair(t *testing.T) {
	a, _, certPath, keyPath := newServingTestApp(t)

	p1 := a.serving.certProviderFor(certPath, keyPath)
	p2 := a.serving.certProviderFor(certPath, keyPath)
	if p1 != p2 {
		t.Error("certProviderFor built a second instance for identical paths — DoT and DoH would each cache the on-disk keypair independently")
	}

	cert2, _ := certtest.For(t, "other.test")
	certPath2, keyPath2 := writeCert(t, t.TempDir(), "other", cert2)
	p3 := a.serving.certProviderFor(certPath2, keyPath2)
	if p3 == p1 {
		t.Error("certProviderFor returned the same instance for two different path pairs")
	}
}

// Listener status and certificate expiry.

// Serving satisfies api.ResolverStatus by converting the reconciler's own
// protocolState into api.ProtocolStatus.
func TestServingReportsThroughTheAPIInterface(t *testing.T) {
	a, _, certPath, keyPath := newServingTestApp(t)
	dotAddr := freeTCPAddr(t)
	enableDoT(t, a, certPath, keyPath, dotAddr)

	dohAddr := freeTCPAddr(t)
	occupied, err := net.Listen("tcp", dohAddr)
	if err != nil {
		t.Fatalf("occupying %s: %v", dohAddr, err)
	}
	t.Cleanup(func() { _ = occupied.Close() })
	enableDoH(t, a, certPath, keyPath, dohAddr)

	want := a.ServingStatus()
	gotDot, gotDoh := a.Serving()

	if gotDot != (api.ProtocolStatus{Enabled: want.DoT.Enabled, Listening: want.DoT.Listening, Addr: want.DoT.Addr, Err: want.DoT.Err}) {
		t.Errorf("Serving() dot = %+v, want it converted from %+v", gotDot, want.DoT)
	}
	if !gotDot.Listening {
		t.Fatal("precondition: DoT should be listening")
	}

	if gotDoh != (api.ProtocolStatus{Enabled: want.DoH.Enabled, Listening: want.DoH.Listening, Addr: want.DoH.Addr, Err: want.DoH.Err}) {
		t.Errorf("Serving() doh = %+v, want it converted from %+v", gotDoh, want.DoH)
	}
	if gotDoh.Listening {
		t.Fatal("precondition: DoH should have failed to bind against an address already in use")
	}
	if gotDoh.Err == "" {
		t.Error("Serving() doh.Err is empty despite a failed bind — the API loses the one actionable detail")
	}
}

func TestCertExpiryWithNothingLoadedReportsNotOk(t *testing.T) {
	a, _, _, _ := newServingTestApp(t)
	if _, _, ok := a.CertExpiry(); ok {
		t.Fatal("CertExpiry reports ok=true before any certificate has ever loaded")
	}
}

func newServingTestAppWithCertExpiry(t *testing.T, dur time.Duration) *App {
	t.Helper()
	pub := mockDNS(t, answerA("5.6.7.8"))
	a := newTestApp(t, withUpstreams(pub))
	cert, _ := certtest.ForWithExpiry(t, "expiry.test", time.Now().Add(dur))
	certPath, keyPath := writeCert(t, t.TempDir(), "expiry", cert)
	enableDoT(t, a, certPath, keyPath, freeTCPAddr(t))
	if !a.ServingStatus().DoT.Listening {
		t.Fatal("precondition: DoT never started, so the certificate never loaded")
	}
	return a
}

func TestCertExpiryWarnsInsideTheThresholdNotOutsideIt(t *testing.T) {
	t.Run("13 days out warns", func(t *testing.T) {
		a := newServingTestAppWithCertExpiry(t, 13*24*time.Hour)
		notAfter, expiringSoon, ok := a.CertExpiry()
		if !ok {
			t.Fatal("CertExpiry reports ok=false after a successful load")
		}
		if !expiringSoon {
			t.Errorf("13 days out: expiringSoon = false, want true (notAfter %v)", notAfter)
		}
	})

	t.Run("15 days out does not warn", func(t *testing.T) {
		a := newServingTestAppWithCertExpiry(t, 15*24*time.Hour)
		notAfter, expiringSoon, ok := a.CertExpiry()
		if !ok {
			t.Fatal("CertExpiry reports ok=false after a successful load")
		}
		if expiringSoon {
			t.Errorf("15 days out: expiringSoon = true, want false (notAfter %v) — a threshold that always fires is indistinguishable from a working one", notAfter)
		}
	})
}

// dohClient builds an http.Client speaking DNS-over-HTTPS against a server
// presenting a certificate for testCertName, trusted via pool.
func dohClient(pool *x509.CertPool) *http.Client {
	return &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			ForceAttemptHTTP2: true,
			TLSClientConfig: &tls.Config{
				ServerName: testCertName,
				RootCAs:    pool,
				MinVersion: tls.VersionTLS12,
			},
		},
	}
}

// askOverDoH sends one RFC 8484 POST for name to addr and fails the test
// unless a real answer comes back.
func askOverDoH(t *testing.T, pool *x509.CertPool, addr, name string) {
	t.Helper()
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	wire, err := m.Pack()
	if err != nil {
		t.Fatalf("packing the query: %v", err)
	}
	resp, err := dohClient(pool).Post(
		"https://"+addr+"/dns-query", "application/dns-message", bytes.NewReader(wire))
	if err != nil {
		t.Fatalf("POST over DoH (%s): %v", name, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("reading the DoH response body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DoH POST for %s returned %d: %s", name, resp.StatusCode, body)
	}
	r := new(dns.Msg)
	if err := r.Unpack(body); err != nil {
		t.Fatalf("unpacking the DoH response: %v", err)
	}
	if len(r.Answer) == 0 {
		t.Fatalf("no answer for %s over DoH, rcode %s", name, dns.RcodeToString[r.Rcode])
	}
}

func TestServingEnablingDoHStartsAnEndpointThatAnswers(t *testing.T) {
	a, pool, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoH(t, a, certPath, keyPath, addr)

	status := a.ServingStatus().DoH
	if !status.Enabled || !status.Listening {
		t.Fatalf("DoH state = %+v, want enabled and listening", status)
	}
	if status.Err != "" {
		t.Errorf("DoH.Err = %q, want empty", status.Err)
	}

	askOverDoH(t, pool, status.Addr, "example.com")
}

// A bind failure whose cause the operator has since cleared is retried, and the
// state corrects itself with no settings write at all.
func TestServingRetriesAFailedBindOnItsOwn(t *testing.T) {
	// Shortened for the test only; restored before anything else runs.
	prev := servingRetryEvery
	servingRetryEvery = 20 * time.Millisecond
	t.Cleanup(func() { servingRetryEvery = prev })

	a, pool, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	// Somebody else holds the address when DoT is enabled.
	squatter, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("occupying %s: %v", addr, err)
	}
	enableDoT(t, a, certPath, keyPath, addr)
	failed := a.ServingStatus().DoT
	if !failed.Enabled || failed.Listening {
		_ = squatter.Close()
		t.Fatalf("precondition: DoT state = %+v, want enabled and not listening", failed)
	}

	// The operator stops whatever it was. No settings write follows.
	if err := squatter.Close(); err != nil {
		t.Fatalf("releasing %s: %v", addr, err)
	}

	deadline := time.Now().Add(5 * time.Second)
	var got protocolState
	for time.Now().Before(deadline) {
		got = a.ServingStatus().DoT
		if got.Listening {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !got.Listening {
		t.Fatalf("DoT never came up after the port was freed: %+v — nothing re-runs a failed reconcile", got)
	}
	// The state saying "listening" is not the claim; answering is.
	askOverDoT(t, pool, got.Addr, "example.com")
}

// The retry only fires for a protocol that is enabled and not listening.
func TestNeedsRetryOnlyForEnabledButNotListening(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   protocolState
		want bool
	}{
		{"off", protocolState{}, false},
		{"listening", protocolState{Enabled: true, Listening: true}, false},
		{"enabled but not listening", protocolState{Enabled: true}, true},
	} {
		if got := needsRetry(tc.in); got != tc.want {
			t.Errorf("needsRetry(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// Turning both protocols off stops the certificate being reported at all.
func TestCertExpiryStopsReportingOnceBothProtocolsAreOff(t *testing.T) {
	a, _, certPath, keyPath := newServingTestApp(t)
	enableDoT(t, a, certPath, keyPath, freeTCPAddr(t))
	if _, _, ok := a.CertExpiry(); !ok {
		t.Fatal("precondition: no certificate loaded while DoT is up")
	}

	setInternal(t, a, "serve.dot.enabled", "false")
	a.applySettings(context.Background())

	if notAfter, expiringSoon, ok := a.CertExpiry(); ok {
		t.Errorf("CertExpiry still reports a certificate (notAfter=%v expiringSoon=%v) after both protocols were turned off", notAfter, expiringSoon)
	}
}

func TestCertExpiryStopsReportingOnceThePathsAreBlanked(t *testing.T) {
	a, _, certPath, keyPath := newServingTestApp(t)
	enableDoT(t, a, certPath, keyPath, freeTCPAddr(t))
	if _, _, ok := a.CertExpiry(); !ok {
		t.Fatal("precondition: no certificate loaded while DoT is up")
	}

	setInternal(t, a, "serve.dot.enabled", "false")
	setInternal(t, a, "serve.tls.cert", "")
	setInternal(t, a, "serve.tls.key", "")
	a.applySettings(context.Background())

	if _, _, ok := a.CertExpiry(); ok {
		t.Error("CertExpiry still reports a certificate after the paths were cleared")
	}
}

// A renewal on disk moves the reported expiry without anyone having to connect
// first.
func TestCertExpiryFollowsARenewalWithoutAHandshake(t *testing.T) {
	a, _, seedCertPath, _ := newServingTestApp(t)
	near, _ := certtest.ForWithExpiry(t, testCertName, time.Now().Add(3*24*time.Hour))
	certPath, keyPath := writeCert(t, filepath.Dir(seedCertPath), "near", near)

	enableDoT(t, a, certPath, keyPath, freeTCPAddr(t))
	_, expiringSoon, ok := a.CertExpiry()
	if !ok || !expiringSoon {
		t.Fatalf("precondition: CertExpiry(ok=%v expiringSoon=%v), want a certificate inside the warning window", ok, expiringSoon)
	}

	// certbot replaces the same two paths in place — the whole reason
	// CertProvider watches mtime rather than reading once.
	renewed, _ := certtest.ForWithExpiry(t, testCertName, time.Now().Add(90*24*time.Hour))
	if err := os.WriteFile(certPath, certtest.EncodeCert(renewed), 0o600); err != nil {
		t.Fatalf("rewriting the certificate: %v", err)
	}
	if err := os.WriteFile(keyPath, certtest.EncodeKey(t, renewed), 0o600); err != nil {
		t.Fatalf("rewriting the key: %v", err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(certPath, future, future); err != nil {
		t.Fatalf("advancing mtime: %v", err)
	}

	// No handshake, no settings write, no reconcile: just the same read the
	// status endpoint makes.
	if _, expiringSoon, ok := a.CertExpiry(); !ok || expiringSoon {
		t.Errorf("CertExpiry(ok=%v expiringSoon=%v) after a renewal — the warning outlived what it warned about", ok, expiringSoon)
	}
}

// --- Follow-up: a shutdown and a reconcile pass cannot interleave ---------

func TestServingReconcilingAfterShutdownAllStartsNothing(t *testing.T) {
	ctx := context.Background()
	a, _, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	enableDoT(t, a, certPath, keyPath, addr)
	if !a.ServingStatus().DoT.Listening {
		t.Fatal("precondition: DoT never started")
	}

	if err := a.serving.shutdownAll(ctx); err != nil {
		t.Fatalf("shutdownAll: %v", err)
	}

	// Settings still say enabled, the address is free again, and the diff
	// in reconcileOne would bind it: only closed stands in the way.
	a.reconcileServing(ctx)

	if dot, doh := a.serving.snapshot(); dot != nil || doh != nil {
		t.Errorf("the reconciler holds dot=%v doh=%v after a pass that ran post-shutdown", dot, doh)
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatalf("%s is bound after a reconcile pass that ran after shutdownAll: %v", addr, err)
	}
	_ = ln.Close()
}

// reopenForTest puts the reconciler back into its just-constructed state, so the
// next iteration below races a shutdown that has not happened yet.
func reopenForTest(r *servingReconciler) {
	r.passMu.Lock()
	defer r.passMu.Unlock()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = false
	r.dot, r.doh = nil, nil
	r.state = servingState{}
}

// A reconcile pass and a shutdown started together leave nothing bound, whichever of
// the two wins the lock.
func TestServingConcurrentShutdownAndReconcileLeaveNothingBound(t *testing.T) {
	ctx := context.Background()
	a, _, certPath, keyPath := newServingTestApp(t)
	addr := freeTCPAddr(t)

	// Proven to bind before anything races over it; then taken back down,
	// so the loop starts from a reconciler that has never been shut down.
	enableDoT(t, a, certPath, keyPath, addr)
	if !a.ServingStatus().DoT.Listening {
		t.Fatal("precondition: DoT never started")
	}
	if err := a.serving.shutdownAll(ctx); err != nil {
		t.Fatalf("shutdownAll: %v", err)
	}
	reopenForTest(&a.serving)

	for i := range 200 {
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			a.reconcileServing(ctx)
		}()
		go func() {
			defer wg.Done()
			<-start
			if err := a.serving.shutdownAll(ctx); err != nil {
				t.Errorf("shutdownAll: %v", err)
			}
		}()
		close(start)
		wg.Wait()

		if dot, doh := a.serving.snapshot(); dot != nil || doh != nil {
			t.Fatalf("iteration %d: the reconciler still holds dot=%v doh=%v after a shutdown", i, dot, doh)
		}
		// The claim, on the socket rather than the bookkeeping: a listener
		// the shutdown does not know about is still bound to the address.
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			t.Fatalf("iteration %d: %s is still bound after a reconcile raced a shutdown: %v", i, addr, err)
		}
		if err := ln.Close(); err != nil {
			t.Fatalf("closing the probe listener: %v", err)
		}
		reopenForTest(&a.serving)
	}
}
