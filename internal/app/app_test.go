package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/config"
	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

func TestApplySettingsFallsBackWhenNoForwarderYet(t *testing.T) {
	ctx := context.Background()
	var upstreamHits atomic.Int64
	upAddr := mockUpstream(t, &upstreamHits)

	dir := t.TempDir()
	cfg := &config.Config{DNSListen: []string{"127.0.0.1:0"}, HTTPListen: ":0", DataDir: dir, LogLevel: "error"}
	cfg.Storage.Driver = "sqlite"
	cfg.Storage.DSN = dir + "/t.db"

	a, err := New(ctx, cfg, "test")
	if err != nil {
		t.Fatal(err)
	}
	s := a.Store()
	if err := s.Settings().SetInternal(ctx, "upstream.strategy", "not-a-real-strategy"); err != nil {
		t.Fatal(err)
	}
	if err := s.Settings().SetInternal(ctx, "upstreams", upAddr); err != nil {
		t.Fatal(err)
	}

	if err := a.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Shutdown(context.Background()) }()
	a.WaitReady(5 * time.Second)

	if !a.fwd.isSet() {
		t.Fatal("forwarder was never installed; applySettings left swappable.h nil")
	}

	c := new(dns.Client)
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn("example.org"), dns.TypeA)
	r, _, err := c.Exchange(m, a.DNSAddr())
	if err != nil {
		t.Fatal(err)
	}
	if r.Rcode != dns.RcodeSuccess || len(r.Answer) == 0 {
		t.Fatalf("resolution failed after forwarder fallback: rcode=%v answer=%v", r.Rcode, r.Answer)
	}
	if upstreamHits.Load() == 0 {
		t.Fatal("mock upstream was never queried; fallback did not use the stored (valid) upstreams")
	}
}

// mockDNS runs a DNS server on 127.0.0.1:0 answering with h and returns its
// address.
func mockDNS(t *testing.T, h dns.HandlerFunc) string {
	t.Helper()
	return mockDNSCounting(t, nil, h)
}

// mockDNSCounting is mockDNS with a hit counter, which is how a test tells
// "answered from the cache" apart from "asked the upstream again".
func mockDNSCounting(t *testing.T, hits *atomic.Int64, h dns.HandlerFunc) string {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &dns.Server{PacketConn: pc, Handler: dns.HandlerFunc(func(w dns.ResponseWriter, m *dns.Msg) {
		if hits != nil {
			hits.Add(1)
		}
		h(w, m)
	})}
	go func() { _ = srv.ActivateAndServe() }()
	t.Cleanup(func() { _ = srv.Shutdown() })
	return pc.LocalAddr().String()
}

// answerA answers every query with one A record holding ip.
func TestStartFiltersFromTheListCacheBeforeServing(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "lists"), 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := &config.Config{DNSListen: []string{"127.0.0.1:0"}, HTTPListen: "127.0.0.1:0", DataDir: dir, LogLevel: "error"}
	cfg.Storage.Driver = "sqlite"
	cfg.Storage.DSN = dir + "/t.db"
	a, err := New(ctx, cfg, "test")
	if err != nil {
		t.Fatal(err)
	}
	s := a.Store()
	if err := s.Settings().SetInternal(ctx, "blocking.mode", "nxdomain"); err != nil {
		t.Fatal(err)
	}
	// TEST-NET-1, port 9: nothing answers, so the background download cannot
	// be what makes this pass.
	lid, err := s.Filters().AddList(ctx, store.List{URL: "http://192.0.2.1:9/hosts", Kind: "block", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Filters().AssignList(ctx, 1, lid); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(dir, "lists", fmt.Sprintf("%d.txt", lid))
	if err := os.WriteFile(cache, []byte("0.0.0.0 ads.example.com\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := a.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Shutdown(context.Background()) }()

	if got := digRcodeQuiet(a.DNSAddr(), "ads.example.com"); got != dns.RcodeNameError {
		t.Fatalf("rcode %s at the moment the listener came up, want NXDOMAIN from the cached list",
			dns.RcodeToString[got])
	}
}

// allowLoopbackLists rebuilds the app's list refresher so it will fetch from an
// httptest server.
func allowLoopbackLists(a *App) {
	a.refresher = filter.NewRefresher(a.st.Filters(), a.st.Clients(), a.engine, a.cfg.DataDir,
		filter.AllowLoopbackTargets())
}

func digRcodeQuiet(addr, name string) int {
	c := new(dns.Client)
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	r, _, err := c.Exchange(m, addr)
	if err != nil {
		return -1
	}
	return r.Rcode
}

func answerA(ip string) dns.HandlerFunc {
	return func(w dns.ResponseWriter, m *dns.Msg) {
		r := new(dns.Msg)
		r.SetReply(m)
		rr, _ := dns.NewRR(m.Question[0].Name + " 300 IN A " + ip)
		r.Answer = []dns.RR{rr}
		_ = w.WriteMsg(r)
	}
}

type testAppOption func(*App, map[string]string)

// withUpstreams points the default upstreams at addrs: where every name no
// zone claims is answered from.
func withUpstreams(addrs ...string) testAppOption {
	return func(_ *App, s map[string]string) { s["upstreams"] = strings.Join(addrs, ",") }
}

// withSetting seeds any other setting, for the cases where the cache's own
// timings are what the test is about.
func withSetting(k, v string) testAppOption {
	return func(_ *App, s map[string]string) { s[k] = v }
}

// withLoopbackLists is allowLoopbackLists for an App the fixture builds, for
// a test whose list is served from httptest.
func withLoopbackLists() testAppOption {
	return func(a *App, _ map[string]string) { allowLoopbackLists(a) }
}

// newTestApp builds and starts a sqlite-backed App on loopback, shut down when the
// test ends.
func newTestApp(t *testing.T, opts ...testAppOption) *App {
	t.Helper()
	return newTestAppOn(t, "sqlite", opts...)
}

// newTestAppOn builds and starts an App on loopback over the named driver,
// shut down when the test ends.
func newTestAppOn(t *testing.T, driver string, opts ...testAppOption) *App {
	t.Helper()
	return newTestAppWith(t, testConfigOn(t, driver), opts...)
}

func newTestAppWith(t *testing.T, cfg *config.Config, opts ...testAppOption) *App {
	t.Helper()
	ctx := context.Background()
	settings := map[string]string{}
	a, err := New(ctx, cfg, "test")
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range opts {
		o(a, settings)
	}
	for k, v := range settings {
		if err := a.Store().Settings().SetInternal(ctx, k, v); err != nil {
			t.Fatal(err)
		}
	}
	if err := a.Start(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Shutdown(context.Background()) })
	a.WaitReady(5 * time.Second)
	return a
}

func mustAddZone(t *testing.T, a *App, z store.Zone) int64 {
	t.Helper()
	id, err := a.Store().Zones().AddZone(context.Background(), z)
	if err != nil {
		t.Fatalf("AddZone(%s): %v", z.Name, err)
	}
	return id
}

func mustZone(t *testing.T, a *App, id int64) store.Zone {
	t.Helper()
	z, err := a.Store().Zones().Zone(context.Background(), id)
	if err != nil {
		t.Fatalf("Zone(%d): %v", id, err)
	}
	return z
}

func mustReloadZones(t *testing.T, a *App) {
	t.Helper()
	if err := a.ReloadZones(context.Background()); err != nil {
		t.Fatalf("ReloadZones: %v", err)
	}
}

// askApp asks the running server for name's A record and returns the first
// answer's address.
func askApp(t *testing.T, a *App, name string) string {
	t.Helper()
	return digA(t, a.DNSAddr(), name)
}

// digAQuiet is digA for the goroutines: it reports the failure in its return
// value rather than calling t.Fatal, which is illegal off the test goroutine.
func digAQuiet(addr, name string) string {
	c := new(dns.Client)
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	r, _, err := c.Exchange(m, addr)
	if err != nil {
		return "error: " + err.Error()
	}
	if len(r.Answer) == 0 {
		return "no answer, rcode " + dns.RcodeToString[r.Rcode]
	}
	a, ok := r.Answer[0].(*dns.A)
	if !ok {
		return "not an A record"
	}
	return a.A.String()
}

// waitFor blocks until cond holds, failing the test rather than hanging if it never
// does.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	waitUntil(t, 5*time.Second, what, cond)
}

// waitUntil is waitFor with the deadline named by the caller, for the cases
// where the thing waited on has a bound of its own that is longer.
func waitUntil(t *testing.T, within time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting for %s", within, what)
		}
		time.Sleep(time.Millisecond)
	}
}

// askAppMsg is askApp for the cases where the answer section is empty and the
// rcode is the point.
func askAppMsg(t *testing.T, a *App, name string) *dns.Msg {
	t.Helper()
	c := new(dns.Client)
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	r, _, err := c.Exchange(m, a.DNSAddr())
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// A forwarder zone routes its suffix to its own upstreams, and the default
// upstreams still answer everything else.
func TestForwarderZoneRoutesToItsUpstreams(t *testing.T) {
	corp := mockDNS(t, answerA("10.0.0.1"))
	pub := mockDNS(t, answerA("5.6.7.8"))

	a := newTestApp(t, withUpstreams(pub))
	mustAddZone(t, a, store.Zone{
		Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
	})
	mustReloadZones(t, a)

	if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
		t.Errorf("in-zone query answered %q, want the forwarder zone's own upstream", got)
	}
	if got := askApp(t, a, "elsewhere.example"); got != "5.6.7.8" {
		t.Errorf("out-of-zone query answered %q, want the default upstream", got)
	}
}

// Disabling releases the suffix.
func TestDisablingAForwarderZoneReleasesItsSuffix(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		corp := mockDNS(t, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		id := mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)
		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("precondition: in-zone query answered %q, want the forwarder zone's own upstream", got)
		}

		z := mustZone(t, a, id)
		z.Enabled = false
		if err := a.Store().Zones().UpdateZone(context.Background(), z); err != nil {
			t.Fatalf("UpdateZone: %v", err)
		}
		mustReloadZones(t, a)

		if got := askApp(t, a, "vpn.corp.example"); got != "5.6.7.8" {
			t.Errorf("after disabling, answered %q, want the default upstream", got)
		}
		if got := askApp(t, a, "nas.corp.example"); got != "5.6.7.8" {
			t.Errorf("after disabling, answered %q, want the default upstream", got)
		}
	})
}

// A forwarder zone naming no upstreams keeps its claim and SERVFAILs.
func TestForwarderZoneWithNoUpstreamsServfails(t *testing.T) {
	pub := mockDNS(t, answerA("5.6.7.8"))
	a := newTestApp(t, withUpstreams(pub))
	mustAddZone(t, a, store.Zone{
		Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: "",
	})
	mustReloadZones(t, a)

	m := askAppMsg(t, a, "vpn.corp.example")
	if m.Rcode != dns.RcodeServerFailure {
		t.Errorf("rcode = %s, want SERVFAIL", dns.RcodeToString[m.Rcode])
	}
	if len(m.Answer) != 0 {
		t.Errorf("answered %v, want nothing — the public internet must not be asked", m.Answer)
	}
}

// A stored forward_to that will not parse fails the same way as none at all.
func TestForwarderZoneWithUnparseableForwardToServfails(t *testing.T) {
	pub := mockDNS(t, answerA("5.6.7.8"))
	a := newTestApp(t, withUpstreams(pub))
	mustAddZone(t, a, store.Zone{
		Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: "10.0.0.1:99999",
	})
	mustReloadZones(t, a)

	m := askAppMsg(t, a, "vpn.corp.example")
	if m.Rcode != dns.RcodeServerFailure {
		t.Errorf("rcode = %s, want SERVFAIL", dns.RcodeToString[m.Rcode])
	}
	if len(m.Answer) != 0 {
		t.Errorf("answered %v, want nothing — an unparseable forward_to must not fall through", m.Answer)
	}
}

// A stub zone claims its suffix too, from the moment it is created and before it has
// fetched anything.
func TestStubZoneClaimsItsSuffixBeforeItsFirstFetch(t *testing.T) {
	pub := mockDNS(t, answerA("5.6.7.8"))
	a := newTestApp(t, withUpstreams(pub))
	mustAddZone(t, a, store.Zone{
		Name: "corp.example", Type: "stub", Enabled: true, Primaries: "127.0.0.1:5399",
	})
	mustReloadZones(t, a)

	m := askAppMsg(t, a, "vpn.corp.example")
	if m.Rcode != dns.RcodeServerFailure {
		t.Errorf("rcode = %s, want SERVFAIL", dns.RcodeToString[m.Rcode])
	}
	if len(m.Answer) != 0 {
		t.Errorf("answered %v, want nothing — an unfetched stub must not fall through to the defaults", m.Answer)
	}
}

// A forwarder-zone answer is cached, which is the whole reason routing lives
// in the forwarder rather than in the resolver middleware.
func TestForwarderZoneAnswersAreCached(t *testing.T) {
	var hits atomic.Int64
	corp := mockDNSCounting(t, &hits, answerA("10.0.0.1"))
	pub := mockDNS(t, answerA("5.6.7.8"))

	a := newTestApp(t, withUpstreams(pub))
	mustAddZone(t, a, store.Zone{
		Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
	})
	mustReloadZones(t, a)

	for i := range 3 {
		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("query %d answered %q", i, got)
		}
	}
	if n := hits.Load(); n != 1 {
		t.Errorf("upstream asked %d times for 3 identical queries, want 1 — answers are not being cached", n)
	}
}

// applySettings builds a *fresh* forwarder on every settings change, and a fresh
// forwarder has no conditional routes of its own.
func TestForwarderZoneRoutingSurvivesASettingsChange(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		corp := mockDNS(t, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))
		pub2 := mockDNS(t, answerA("6.6.6.6"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)
		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("precondition: in-zone query answered %q, want the forwarder zone's own upstream", got)
		}

		// Set (unlike SetInternal) bumps config_version and notifies Changes(),
		// which the app's watcher goroutine picks up and calls applySettings on.
		if err := a.Store().Settings().Set(context.Background(), "upstreams", pub2); err != nil {
			t.Fatalf("Set(upstreams): %v", err)
		}
		// Poll on names outside every zone — a fresh one each time, since a repeat
		// would be answered from the cache — until the new default answers.
		deadline := time.Now().Add(5 * time.Second)
		for i := 0; ; i++ {
			if got := askApp(t, a, fmt.Sprintf("probe%d.example", i)); got == "6.6.6.6" {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the upstreams setting never took effect, so the forwarder was never rebuilt")
			}
			time.Sleep(20 * time.Millisecond)
		}

		if got := askApp(t, a, "nas.corp.example"); got != "10.0.0.1" {
			t.Errorf("after a settings change, in-zone query answered %q, want the zone's own upstream — the rebuilt forwarder lost its conditional routes", got)
		}
	})
}

// seedForwarderZones adds n enabled forwarder zones all pointing at addr.
func seedForwarderZones(t *testing.T, a *App, n int, addr string) {
	t.Helper()
	for i := range n {
		mustAddZone(t, a, store.Zone{
			Name: fmt.Sprintf("bulk%d.example", i), Type: "forwarder", Enabled: true, ForwardTo: addr,
		})
	}
}

func forwardReq(name string) *dnssrv.Request {
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	return &dnssrv.Request{Msg: m}
}

// applySettings must install the routing table on the fresh forwarder BEFORE
// swapping it in, not after.
func TestApplySettingsInstallsRoutesBeforeTheForwarderGoesLive(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		ctx := context.Background()
		corp := mockDNS(t, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		seedForwarderZones(t, a, 400, corp)
		mustReloadZones(t, a)

		// In-zone queries, a fresh name each time, for the whole of a settings
		// change and for no longer.
		const wantSamples = 20
		var asked, leaked, seq atomic.Int64
		for pass := 0; asked.Load() < wantSamples; pass++ {
			if pass == 20 {
				t.Fatalf("only %d in-zone queries landed during %d settings changes; the fixture is not measuring anything", asked.Load(), pass)
			}
			stop := make(chan struct{})
			var wg sync.WaitGroup
			for range 4 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for {
						select {
						case <-stop:
							return
						default:
						}
						resp, err := a.fwd.ServeDNS(ctx, forwardReq(fmt.Sprintf("h%d.bulk0.example", seq.Add(1))))
						asked.Add(1)
						if err == nil && resp != nil && resp.Upstream == pub {
							leaked.Add(1)
						}
					}
				}()
			}
			a.applySettings(ctx)
			close(stop)
			wg.Wait()
		}

		if n := leaked.Load(); n != 0 {
			t.Errorf("%d of %d in-zone queries reached the default upstream during a settings change — the forwarder went live before its routing table did, and every one of those answers is now cached", n, asked.Load())
		}
	})
}

// Concurrent settings and zone reloads must preserve conditional routes.
func TestZoneReloadDoesNotLoseRoutesAgainstASettingsChange(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		ctx := context.Background()
		corp := mockDNS(t, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		seedForwarderZones(t, a, 400, corp)
		mustReloadZones(t, a)

		// inSnapshot is what scopes the assertion below to the lock under test.
		inSnapshot := func(name string) bool {
			for _, z := range a.resolver.Snapshot().Zones() {
				if z.Name == name {
					return true
				}
			}
			return false
		}

		const iterations = 120
		lost, notInSnapshot := 0, 0
		for i := range iterations {
			name := fmt.Sprintf("added%d.example", i)
			// The stagger is what "already in flight" means, and it is swept rather
			// than fixed because the window is an interleaving and not an instant.
			stagger := time.Duration(1+i%4) * time.Millisecond
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				a.applySettings(ctx)
			}()
			go func() {
				defer wg.Done()
				time.Sleep(stagger)
				mustAddZone(t, a, store.Zone{
					Name: name, Type: "forwarder", Enabled: true, ForwardTo: corp,
				})
				if err := a.ReloadZones(ctx); err != nil {
					t.Errorf("iteration %d: ReloadZones: %v", i, err)
				}
			}()
			wg.Wait()

			resp, err := a.fwd.ServeDNS(ctx, forwardReq("host."+name))
			if err != nil || resp == nil {
				t.Fatalf("iteration %d: ServeDNS: %v", i, err)
			}
			if resp.Upstream == corp {
				continue
			}
			if inSnapshot(name) {
				lost++
				continue
			}
			// A zone that never reached the served snapshot had no route to lose:
			// conditionalRoutes walks the snapshot, so a zone absent from it
			// provably has no entry in the table this lock protects.
			notInSnapshot++
		}
		// If the resolver defect swallowed most of the run there is nothing left
		// for the assertion to be about, and a green result would be vacuous.
		if notInSnapshot > iterations/10 {
			t.Fatalf("%d of %d iterations never reached the served snapshot; this test is no longer measuring the routing table", notInSnapshot, iterations)
		}
		if lost != 0 {
			t.Errorf("%d of %d reloads lost the zone they had just added, while the zone was in the served snapshot: its suffix resolves through the default upstreams, and nothing repairs the table until an unrelated zone edit", lost, iterations)
		}
	})
}

// startAXFRPrimary serves one tiny zone over AXFR on a loopback TCP port.
func startAXFRPrimary(t *testing.T, zone string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	soa, err := dns.NewRR(fmt.Sprintf("%s. 900 IN SOA ns1.%s. hostadmin.%s. 7 900 300 604800 900", zone, zone, zone))
	if err != nil {
		t.Fatal(err)
	}
	ns, err := dns.NewRR(fmt.Sprintf("%s. 3600 IN NS ns1.%s.", zone, zone))
	if err != nil {
		t.Fatal(err)
	}
	mux := dns.NewServeMux()
	mux.HandleFunc(dns.Fqdn(zone), func(w dns.ResponseWriter, r *dns.Msg) {
		ch := make(chan *dns.Envelope)
		tr := new(dns.Transfer)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() { defer wg.Done(); _ = tr.Out(w, r, ch) }()
		ch <- &dns.Envelope{RR: []dns.RR{soa, ns, soa}}
		close(ch)
		wg.Wait()
		_ = w.Close()
	})
	srv := &dns.Server{Listener: ln, Handler: mux}
	go func() { _ = srv.ActivateAndServe() }()
	t.Cleanup(func() { _ = srv.Shutdown() })
	return ln.Addr().String()
}

// Every path that publishes a new served snapshot has to publish the routing table
// that snapshot implies, and a transfer is one of those paths.
func TestATransferPublishesTheRoutingTableItsSnapshotImplies(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		ctx := context.Background()
		pub := mockDNS(t, answerA("5.6.7.8"))
		a := newTestAppOn(t, driver, withUpstreams(pub))

		// The trigger: a secondary with a primary that will actually answer.
		primary := startAXFRPrimary(t, "xfer.example")
		secID := mustAddZone(t, a, store.Zone{
			Name: "xfer.example", Type: "secondary", Enabled: true, Primaries: primary,
			SOANS: "ns1.xfer.example", SOAMbox: "hostadmin.xfer.example",
			SOASerial: 1, SOARefresh: 900, SOARetry: 300, SOAExpire: 604800,
			SOAMinimum: 900, SOATTL: 900,
		})

		// The zone whose claim is at stake, added with nothing reloading after
		// it: the routing table the forwarder holds does not name it yet.
		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "stub", Enabled: true, Primaries: "127.0.0.1:5399",
		})

		if _, err := a.zoneRefresh.Refresh(ctx, secID); err != nil {
			t.Fatalf("Refresh: %v", err)
		}

		// A stub that has not fetched names no upstreams, so claiming its suffix is
		// SERVFAIL and losing the claim is the default upstream's answer.
		m := askAppMsg(t, a, "vpn.corp.example")
		if m.Rcode != dns.RcodeServerFailure || len(m.Answer) != 0 {
			t.Errorf("after a transfer, vpn.corp.example answered %s %v, want SERVFAIL and nothing — "+
				"the transfer republished the snapshot without the routing table it implies, so the stub's suffix reached the public upstreams",
				dns.RcodeToString[m.Rcode], m.Answer)
		}
	})
}

// startStubMaster answers the two ordinary queries a stub's fetch makes — SOA for
// the schedule, NS with glue for the delegation — on a loopback UDP port.
func startStubMaster(t *testing.T, zone, nsIP string) string {
	t.Helper()
	mustRR := func(line string) dns.RR {
		rr, err := dns.NewRR(line)
		if err != nil {
			t.Fatalf("dns.NewRR(%q): %v", line, err)
		}
		return rr
	}
	soa := mustRR(fmt.Sprintf("%s. 900 IN SOA ns1.%s. hostadmin.%s. 7 900 300 604800 900", zone, zone, zone))
	ns := mustRR(fmt.Sprintf("%s. 3600 IN NS ns1.%s.", zone, zone))
	glue := mustRR(fmt.Sprintf("ns1.%s. 3600 IN A %s", zone, nsIP))

	return mockDNS(t, func(w dns.ResponseWriter, m *dns.Msg) {
		r := new(dns.Msg)
		r.SetReply(m)
		r.Authoritative = true
		if len(m.Question) == 1 {
			switch m.Question[0].Qtype {
			case dns.TypeSOA:
				r.Answer = []dns.RR{soa}
			case dns.TypeNS:
				r.Answer, r.Extra = []dns.RR{ns}, []dns.RR{glue}
			}
		}
		_ = w.WriteMsg(r)
	})
}

func TestAStubFetchPublishesTheRoutingTableItsSnapshotImplies(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		ctx := context.Background()
		pub := mockDNS(t, answerA("5.6.7.8"))
		a := newTestAppOn(t, driver, withUpstreams(pub))

		// The trigger: a stub with a master that will actually answer.
		master := startStubMaster(t, "fetch.example", "10.9.0.1")
		fetchID := mustAddZone(t, a, store.Zone{
			Name: "fetch.example", Type: "stub", Enabled: true, Primaries: master,
		})

		// The zone whose claim is at stake, added with nothing reloading after
		// it: the routing table the forwarder holds does not name it yet.
		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "stub", Enabled: true, Primaries: "127.0.0.1:5399",
		})

		if _, err := a.zoneRefresh.Refresh(ctx, fetchID); err != nil {
			t.Fatalf("Refresh: %v", err)
		}
		if got := a.conditionalRoutes()["fetch.example"]; len(got) != 1 || got[0] != "10.9.0.1:53" {
			t.Fatalf("the fetched stub's routes = %v, want [10.9.0.1:53]: the fetch did not install its delegation", got)
		}

		// A stub that has not fetched names no upstreams, so claiming its suffix is
		// SERVFAIL and losing the claim is the default upstream's answer.
		m := askAppMsg(t, a, "vpn.corp.example")
		if m.Rcode != dns.RcodeServerFailure || len(m.Answer) != 0 {
			t.Errorf("after a stub fetch, vpn.corp.example answered %s %v, want SERVFAIL and nothing — "+
				"the fetch republished the snapshot without the routing table it implies, so a claimed suffix reached the public upstreams",
				dns.RcodeToString[m.Rcode], m.Answer)
		}
	})
}

// The fresh half: an entry still inside its TTL is served on a hit, so pick
// is never reached and the claim is bypassed entirely.
func TestAClaimedSuffixIsNotAnsweredFromWhatTheDefaultUpstreamsCached(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		var corpHits atomic.Int64
		corp := mockDNSCounting(t, &corpHits, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))

		// The name resolves publicly, which is why you are about to claim it.
		if got := askApp(t, a, "www.corp.example"); got != "5.6.7.8" {
			t.Fatalf("precondition: %q, want the public answer — the fixture is not set up", got)
		}
		// The sample this test needs, guaranteed rather than assumed: there is
		// actually an entry to be wrongly served.
		if n := a.dnsCache.Len(); n == 0 {
			t.Fatal("precondition: the public answer was not cached, so there is nothing here to bypass the claim")
		}

		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)

		if got := askApp(t, a, "www.corp.example"); got != "10.0.0.1" {
			t.Errorf("the claimed suffix answered %q, want the zone's own upstream — the pre-claim entry is still being served", got)
		}
		if corpHits.Load() == 0 {
			t.Error("the zone's own upstream was never asked: the answer came from the cache, above the routing table")
		}
	})
}

// The stale half, and the worse one.
func TestAClaimedSuffixServfailsRatherThanServingThePublicAnswerStale(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		pub := mockDNS(t, answerA("5.6.7.8"))
		a := newTestAppOn(t, driver, withUpstreams(pub), withSetting("cache.max_ttl", "1"))

		if got := askApp(t, a, "www.corp.example"); got != "5.6.7.8" {
			t.Fatalf("precondition: %q, want the public answer — the fixture is not set up", got)
		}
		if n := a.dnsCache.Len(); n == 0 {
			t.Fatal("precondition: the public answer was not cached, so there is nothing here to serve stale")
		}
		// Past the entry's TTL and nowhere near serve_stale_for: stale, and
		// servable.
		time.Sleep(1300 * time.Millisecond)

		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: "127.0.0.1:1",
		})
		mustReloadZones(t, a)

		m := askAppMsg(t, a, "www.corp.example")
		if m.Rcode != dns.RcodeServerFailure {
			t.Errorf("rcode = %s, want SERVFAIL", dns.RcodeToString[m.Rcode])
		}
		if len(m.Answer) != 0 {
			t.Errorf("answered %v, want nothing — a claimed suffix whose upstreams are down must not be answered by a stale public entry", m.Answer)
		}
	})
}

// The purge is scoped to the suffixes whose routing actually changed, and this is
// what says so.
func TestAReloadThatChangesNoRoutingLeavesTheCacheAlone(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		var corpHits atomic.Int64
		corp := mockDNSCounting(t, &corpHits, answerA("10.0.0.1"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)
		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("precondition: %q, want the zone's own upstream", got)
		}
		if n := corpHits.Load(); n != 1 {
			t.Fatalf("precondition: %d upstream calls, want 1 — nothing was cached to preserve", n)
		}

		// A record edit's reload: the table is rebuilt and reinstalled, and it is
		// identical to the one already installed.
		mustAddZone(t, a, store.Zone{Name: "unrelated.example", Type: "primary", Enabled: true})
		mustReloadZones(t, a)

		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Errorf("answered %q, want the zone's own upstream", got)
		}
		if n := corpHits.Load(); n != 1 {
			t.Errorf("the zone's upstream was asked %d times, want 1 — a reload that changed no routing threw its cached answers away", n)
		}
	})
}

// The third way a route set changes, after added and removed: altered.
func TestRetargetingAForwarderZoneDropsWhatTheOldUpstreamAnswered(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		before := mockDNS(t, answerA("10.0.0.1"))
		after := mockDNS(t, answerA("10.0.0.2"))
		pub := mockDNS(t, answerA("5.6.7.8"))

		a := newTestAppOn(t, driver, withUpstreams(pub))
		id := mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: before,
		})
		mustReloadZones(t, a)
		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("precondition: %q, want the zone's first upstream", got)
		}

		z := mustZone(t, a, id)
		z.ForwardTo = after
		if err := a.Store().Zones().UpdateZone(context.Background(), z); err != nil {
			t.Fatalf("UpdateZone: %v", err)
		}
		mustReloadZones(t, a)

		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.2" {
			t.Errorf("after retargeting, answered %q, want the zone's new upstream — the old one's answer is still cached", got)
		}
	})
}

// W3: the singleflight key is route-blind, so a query issued *entirely after* the
// claim can still be answered by one that went out before it.
func TestAQueryIssuedAfterTheClaimIsNotAnsweredByALookupSentBeforeIt(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		release := make(chan struct{})
		var pubHits, corpHits atomic.Int64
		pub := mockDNSCounting(t, &pubHits, func(w dns.ResponseWriter, m *dns.Msg) {
			<-release // held at the default upstream, from before the claim
			answerA("5.6.7.8")(w, m)
		})
		corp := mockDNSCounting(t, &corpHits, answerA("10.0.0.1"))

		a := newTestAppOn(t, driver, withUpstreams(pub))

		// The leader: dispatched to the default upstreams while nothing claims
		// the suffix, and still out there when the claim lands.
		leaderDone := make(chan string, 1)
		go func() { leaderDone <- digAQuiet(a.DNSAddr(), "www.corp.example") }()
		waitFor(t, "the leader to reach the default upstream", func() bool { return pubHits.Load() == 1 })

		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)

		// The follower: issued after the claim is installed and the purge has
		// run, against an empty cache.
		followerDone := make(chan string, 1)
		go func() { followerDone <- digAQuiet(a.DNSAddr(), "www.corp.example") }()

		// Long enough for the follower to have reached the cache and joined the
		// leader's group if it was going to.
		var follower string
		select {
		case follower = <-followerDone:
		case <-time.After(500 * time.Millisecond):
		}
		close(release)
		if follower == "" {
			follower = <-followerDone
		}
		<-leaderDone

		if follower != "10.0.0.1" {
			t.Errorf("a query issued after the claim answered %q, want the zone's own upstream — "+
				"it was collapsed onto a lookup dispatched to the default upstreams before the suffix was claimed", follower)
		}
		if corpHits.Load() == 0 {
			t.Error("the zone's own upstream was never asked: the query never left the singleflight group it joined")
		}
	})
}

func TestAClaimedSuffixStillServesItsOwnAnswersStale(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		var dead atomic.Bool
		corp := mockDNS(t, func(w dns.ResponseWriter, m *dns.Msg) {
			if dead.Load() {
				r := new(dns.Msg)
				r.SetRcode(m, dns.RcodeServerFailure)
				_ = w.WriteMsg(r)
				return
			}
			answerA("10.0.0.1")(w, m)
		})
		pub := mockDNS(t, answerA("5.6.7.8"))

		// max_ttl 1 ages the entry out in a second; serve_stale_for keeps its
		// default, so it is stale and still very much servable.
		a := newTestAppOn(t, driver, withUpstreams(pub), withSetting("cache.max_ttl", "1"))
		mustAddZone(t, a, store.Zone{
			Name: "corp.example", Type: "forwarder", Enabled: true, ForwardTo: corp,
		})
		mustReloadZones(t, a)

		if got := askApp(t, a, "vpn.corp.example"); got != "10.0.0.1" {
			t.Fatalf("precondition: %q, want the zone's own upstream — nothing was cached to go stale", got)
		}
		dead.Store(true)
		time.Sleep(1300 * time.Millisecond)

		m := askAppMsg(t, a, "vpn.corp.example")
		if m.Rcode != dns.RcodeSuccess || len(m.Answer) != 1 {
			t.Fatalf("rcode = %s, answer = %v; want NOERROR and the zone's own stale answer",
				dns.RcodeToString[m.Rcode], m.Answer)
		}
		if a, ok := m.Answer[0].(*dns.A); !ok || a.A.String() != "10.0.0.1" {
			t.Errorf("answered %v, want the zone's own upstream's answer served stale", m.Answer[0])
		}
		// The distinguishing fact: it is *stale*, not a fresh re-fetch — the
		// upstream is refusing every query by now.
		if ttl := m.Answer[0].Header().Ttl; ttl != 30 {
			t.Errorf("TTL %d, want 30 — a stale answer is served at 30, so this was not the stale path", ttl)
		}
	})
}

func blockingSOAPrimary(t *testing.T) (string, chan struct{}) {
	t.Helper()
	probed := make(chan struct{}, 4)
	release := make(chan struct{})
	addr := mockDNS(t, func(dns.ResponseWriter, *dns.Msg) {
		select {
		case probed <- struct{}{}:
		default:
		}
		<-release
	})
	t.Cleanup(func() { close(release) })
	return addr, probed
}

// logWatcher closes seen the first time a record's message contains msg.
type logWatcher struct {
	msg  string
	once sync.Once
	seen chan struct{}
}

func (h *logWatcher) Enabled(context.Context, slog.Level) bool { return true }

func (h *logWatcher) Handle(_ context.Context, r slog.Record) error {
	if strings.Contains(r.Message, h.msg) {
		h.once.Do(func() { close(h.seen) })
	}
	return nil
}

func (h *logWatcher) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logWatcher) WithGroup(string) slog.Handler      { return h }

// watchLogs installs h as the default logger for one test.
func watchLogs(t *testing.T, msg string) *logWatcher {
	t.Helper()
	h := &logWatcher{msg: msg, seen: make(chan struct{})}
	prev := slog.Default()
	slog.SetDefault(slog.New(h))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return h
}

// logCounter is logWatcher for the cases where how *many* times a line was
// written is the property, not whether it was.
type logCounter struct {
	msg string
	mu  sync.Mutex
	n   int
}

func (h *logCounter) Enabled(context.Context, slog.Level) bool { return true }

func (h *logCounter) Handle(_ context.Context, r slog.Record) error {
	if strings.Contains(r.Message, h.msg) {
		h.mu.Lock()
		h.n++
		h.mu.Unlock()
	}
	return nil
}

func (h *logCounter) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logCounter) WithGroup(string) slog.Handler      { return h }

func (h *logCounter) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.n
}

func countLogs(t *testing.T, msg string) *logCounter {
	t.Helper()
	h := &logCounter{msg: msg}
	prev := slog.Default()
	slog.SetDefault(slog.New(h))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return h
}

func TestUnusableIntSettingIsWarnedOncePerValue(t *testing.T) {
	ctx := context.Background()
	a, err := New(ctx, testConfig(t.TempDir()), "test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Store().Close() })
	counter := countLogs(t, "unusable setting")

	read := func() {
		t.Helper()
		if got := a.getInt(ctx, "qlog.retention_days", 90); got != 90 {
			t.Fatalf("getInt returned %d for an unusable value, want the fallback 90", got)
		}
	}

	setInternal(t, a, "qlog.retention_days", "ninety")
	read()
	read()
	read()
	if got := counter.count(); got != 1 {
		t.Errorf("one bad value warned %d times, want 1 — a reload loop would fill the log", got)
	}

	setInternal(t, a, "qlog.retention_days", "ninety-one")
	read()
	if got := counter.count(); got != 2 {
		t.Errorf("a different bad value warned %d times in total, want 2", got)
	}

	// A key that reads cleanly is forgotten, so breaking it again is news.
	setInternal(t, a, "qlog.retention_days", "30")
	if got := a.getInt(ctx, "qlog.retention_days", 90); got != 30 {
		t.Fatalf("getInt = %d, want the stored 30", got)
	}
	setInternal(t, a, "qlog.retention_days", "ninety-one")
	read()
	if got := counter.count(); got != 3 {
		t.Errorf("a value that broke, was fixed and broke again warned %d times in total, want 3", got)
	}
}

// An inbound NOTIFY replies first and works afterwards (RFC 1996 §4.7), so the work
// runs in a goroutine of its own under a context the request's cancellation cannot
// reach.
func TestShutdownWaitsForTheWorkAnInboundNotifyStarted(t *testing.T) {
	forEachDriver(t, func(t *testing.T, driver string) {
		primary, probed := blockingSOAPrimary(t)
		a := newTestAppOn(t, driver)

		const apex = "notified.example"
		mustAddZone(t, a, store.Zone{
			Name: apex, Type: "secondary", Enabled: true, Primaries: primary,
			SOANS: "ns1." + apex, SOAMbox: "hostadmin." + apex,
			SOASerial: 1, SOARefresh: 3600, SOARetry: 600, SOAExpire: 604800,
			SOAMinimum: 300, SOATTL: 900,
			RefreshedAt: time.Now().UnixMilli(),
		})
		mustReloadZones(t, a)

		watcher := watchLogs(t, "SOA probe after a notify failed")

		m := new(dns.Msg).SetNotify(dns.Fqdn(apex))
		reply, _, err := new(dns.Client).Exchange(m, a.DNSAddr())
		if err != nil {
			t.Fatalf("NOTIFY: %v", err)
		}
		if reply.Rcode != dns.RcodeSuccess {
			t.Fatalf("NOTIFY answered %s, want NOERROR", dns.RcodeToString[reply.Rcode])
		}
		select {
		case <-probed:
		case <-time.After(5 * time.Second):
			t.Fatal("the NOTIFY was answered but no SOA probe reached the primary")
		}

		if err := a.Shutdown(context.Background()); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
		select {
		case <-watcher.seen:
		default:
			t.Fatal("Shutdown returned while the goroutine an admitted NOTIFY started was still probing a primary — " +
				"its lifetime is outside App.wg, so the store closes underneath it")
		}
	})
}

// applySettings rebuilds the forwarder on every settings write and must retire the
// one it displaces. swappable.set returns the displaced Forwarder and has exactly
// one call site.
func TestApplySettingsClosesTheForwarderItDisplaces(t *testing.T) {
	ctx := context.Background()
	a := newTestApp(t, withUpstreams(mockDNS(t, answerA("5.6.7.8"))))

	old := a.fwd.forwarder()
	if old == nil {
		t.Fatal("no forwarder was ever installed")
	}
	if old.Closed() {
		t.Fatal("the live forwarder is already closed")
	}

	// SetInternal, not Set: this drives applySettings directly rather than
	// waking the watcher, so the assertion runs after exactly one swap.
	if err := a.Store().Settings().SetInternal(ctx, "upstreams", mockDNS(t, answerA("6.6.6.6"))); err != nil {
		t.Fatalf("SetInternal(upstreams): %v", err)
	}
	a.applySettings(ctx)

	if a.fwd.forwarder() == old {
		t.Fatal("the forwarder was not replaced, so there was nothing to close")
	}
	if !old.Closed() {
		t.Error("the displaced forwarder was never closed: every settings save leaks its pooled connections")
	}
}

// Rung three of the applySettings ladder — the hardcoded plaintext defaults — had
// never executed under test.
func TestApplySettingsRecordsAnEncryptionDowngradeOnTheLastRung(t *testing.T) {
	ctx := context.Background()
	// Parses as far as the scheme and no further: missing "#name". Nothing
	// dials here — the defaults' forwarder is built, not used.
	a := newTestApp(t, withUpstreams("tls://1.1.1.1:853"))

	if !a.fwd.isSet() {
		t.Fatal("no forwarder installed: the ladder did not reach its last rung")
	}
	active, reason := a.UpstreamDowngrade()
	if !active {
		t.Fatal("the server is resolving in the clear against the default resolvers and says nothing about it")
	}
	if !strings.Contains(reason, "tls://1.1.1.1:853") {
		t.Errorf("reason = %q, want the rejected entry named", reason)
	}

	// And it clears when the operator fixes the setting. A warning that
	// survives the fix is worse than no warning.
	if err := a.Store().Settings().SetInternal(ctx, "upstreams", "tls://1.1.1.1:853#cloudflare-dns.com"); err != nil {
		t.Fatalf("SetInternal(upstreams): %v", err)
	}
	a.applySettings(ctx)
	if active, reason := a.UpstreamDowngrade(); active {
		t.Errorf("still downgraded after a successful apply with encrypted upstreams: %q", reason)
	}
}

func TestApplySettingsDoesNotCallAPlaintextFallbackADowngrade(t *testing.T) {
	// "#name" has no meaning on a plain entry, so this reaches the same rung.
	a := newTestApp(t, withUpstreams("1.1.1.1:53#cloudflare-dns.com"))

	if !a.fwd.isSet() {
		t.Fatal("no forwarder installed: the ladder did not reach its last rung")
	}
	if active, reason := a.UpstreamDowngrade(); active {
		t.Errorf("a plaintext value that would not parse was reported as an encryption downgrade: %q", reason)
	}
}

// applySettings re-reads blocking.mode and qlog.privacy on every settings change,
// and a store that cannot answer must not read as "the operator chose the default".
func TestSettingsReadFailureLeavesBlockingModeAndPrivacyUntouched(t *testing.T) {
	ctx := context.Background()
	pub := mockDNS(t, answerA("5.6.7.8"))
	a := newTestApp(t, withUpstreams(pub),
		withSetting("blocking.mode", "nxdomain"), withSetting("qlog.privacy", "anon"))

	if _, err := a.Store().Filters().AddRule(ctx, store.Rule{
		GroupID: 1, Action: "block", Pattern: "ads.example.com",
	}); err != nil {
		t.Fatalf("AddRule: %v", err)
	}
	if err := a.refresher.RefreshAll(ctx); err != nil {
		t.Fatalf("RefreshAll: %v", err)
	}
	a.applySettings(ctx)

	entries, unsubscribe := a.logger.Subscribe()
	defer unsubscribe()

	check := func(when string) {
		t.Helper()
		if r := askAppMsg(t, a, "ads.example.com"); r.Rcode != dns.RcodeNameError {
			t.Errorf("%s: blocked query answered %s, want NXDOMAIN", when, dns.RcodeToString[r.Rcode])
		}
		select {
		case e := <-entries:
			if e.ClientIP != "127.0.0.0" {
				t.Errorf("%s: query log kept client IP %q, want it anonymised to 127.0.0.0", when, e.ClientIP)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: the query was never logged", when)
		}
	}
	check("before the failed read")

	failed, cancel := context.WithCancel(ctx)
	cancel() // every store read under this context now returns an error
	a.applySettings(failed)

	check("after the failed read")
}

// A settings write must not put the blocklist downloader on the network.
func TestSettingsChangeCompilesWithoutDownloading(t *testing.T) {
	pub := mockDNS(t, answerA("5.6.7.8"))
	pub2 := mockDNS(t, answerA("6.6.6.6"))
	a := newTestApp(t, withUpstreams(pub))
	ctx := context.Background()

	id, err := a.Store().Filters().AddList(ctx, store.List{
		URL: "http://127.0.0.1:1/hosts", Kind: "block", Enabled: true,
	})
	if err != nil {
		t.Fatalf("AddList: %v", err)
	}
	if l := listByID(t, a, id); l.LastAttempt != 0 || l.LastStatus != store.ListStatusPending {
		t.Fatalf("precondition: the list is already %s (attempt %d); an attempt during the settings change would not show up",
			l.LastStatus, l.LastAttempt)
	}

	// Set (unlike SetInternal) bumps config_version and notifies Changes(),
	// which is what the watcher goroutine is waiting on.
	if err := a.Store().Settings().Set(ctx, "upstreams", pub2); err != nil {
		t.Fatalf("Set(upstreams): %v", err)
	}
	// Poll a fresh name each time — a repeat would be answered from the cache —
	// until the new default answers.
	deadline := time.Now().Add(5 * time.Second)
	for i := 0; ; i++ {
		if got := askApp(t, a, fmt.Sprintf("probe%d.example", i)); got == "6.6.6.6" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the upstreams setting never took effect, so the watcher never ran")
		}
		time.Sleep(20 * time.Millisecond)
	}

	// The refresh call follows applySettings immediately, so an attempt would
	// already be recorded by the time the poll above sees its effect.
	window := time.Now().Add(time.Second)
	for time.Now().Before(window) {
		if l := listByID(t, a, id); l.LastAttempt != 0 || l.LastStatus != store.ListStatusPending {
			t.Fatalf("a settings change fetched the list (status %s, attempt %d); it must compile from the cache the ticker fills",
				l.LastStatus, l.LastAttempt)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func listByID(t *testing.T, a *App, id int64) store.List {
	t.Helper()
	ls, err := a.Store().Filters().Lists(context.Background())
	if err != nil {
		t.Fatalf("Lists: %v", err)
	}
	for _, l := range ls {
		if l.ID == id {
			return l
		}
	}
	t.Fatalf("list %d is gone", id)
	return store.List{}
}

func TestPausesSurviveRestart(t *testing.T) {
	ctx := context.Background()
	cfg := testConfig(t.TempDir())

	first, err := New(ctx, cfg, "test")
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Start(ctx); err != nil {
		t.Fatal(err)
	}
	first.WaitReady(5 * time.Second)
	first.engine.Pause(filter.PauseClient, 4, time.Hour)
	first.engine.Pause(filter.PauseGroup, 2, 20*time.Millisecond)
	until, _ := first.engine.PausedUntil(0, 4)
	if err := first.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	// Long enough for the group's pause to be over before the second app
	// reads it, short enough not to be felt.
	time.Sleep(50 * time.Millisecond)

	// Same config, so the same store: this is the restart.
	second, err := New(ctx, cfg, "test")
	if err != nil {
		t.Fatal(err)
	}
	if err := second.Start(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = second.Shutdown(context.Background()) })
	second.WaitReady(5 * time.Second)

	got, kind := second.engine.PausedUntil(0, 4)
	if kind != filter.PauseClient || !got.Equal(until) {
		t.Fatalf("after the restart PausedUntil(0, 4) = %v %q, want the client pause ending %v", got, kind, until)
	}
	if got, kind := second.engine.PausedUntil(2, 0); !got.IsZero() {
		t.Fatalf("a pause that ran out while the process was down came back: %v %q", got, kind)
	}

	// And what the *next* restart would read carries no expired entry, so
	// nothing accumulates in the row to be resurrected later.
	second.engine.Pause(filter.PauseGlobal, 0, time.Hour)
	v, ok, err := second.Store().Settings().Get(ctx, filter.PausesKey)
	if err != nil || !ok {
		t.Fatalf("the pause row is gone: %q %v %v", v, ok, err)
	}
	if strings.Contains(v, `"2"`) {
		t.Fatalf("the expired group pause is still being written: %s", v)
	}
}

func TestAppIsTheSyncer(t *testing.T) {
	ctx := context.Background()
	a := newTestApp(t)

	if peer := a.PeerURL(); peer != "" {
		t.Fatalf("PeerURL = %q on a main", peer)
	}
	if st := a.Status(); st.Role != "main" || len(st.Replicas) != 0 {
		t.Fatalf("status %+v", st)
	}

	code, _, err := a.NewPairingCode(ctx)
	if err != nil {
		t.Fatalf("NewPairingCode: %v", err)
	}
	if _, err := a.Pair(ctx, api.PairRequest{
		Code: code, InstanceID: "r1", DNSAddr: "10.0.0.6:53",
	}); err != nil {
		t.Fatalf("Pair: %v", err)
	}
	if err := a.Heartbeat(ctx, "r1", 7, true); err != nil {
		t.Fatalf("Heartbeat: %v", err)
	}
	// A probe from a box this main was told to forget is the API's 401, not
	// a store failure, so the sentinel has to survive the delegation.
	if err := a.Heartbeat(ctx, "nobody", 1, false); !errors.Is(err, api.ErrNotRegistered) {
		t.Fatalf("Heartbeat for an unknown id = %v, want api.ErrNotRegistered", err)
	}
	st := a.Status()
	if len(st.Replicas) != 1 || st.Replicas[0].InstanceID != "r1" || st.Replicas[0].VersionApplied != 7 {
		t.Fatalf("replicas %+v", st.Replicas)
	}
	if st.Replicas[0].LastSeen == 0 {
		t.Fatalf("the pairing is not dated: %+v", st.Replicas[0])
	}

	// The replica's half, the moment the setting lands.
	if err := a.Store().Settings().Set(ctx, "sync.peer_url", "http://main.example"); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if peer := a.PeerURL(); peer != "http://main.example" {
		t.Fatalf("PeerURL = %q", peer)
	}
	if st := a.Status(); st.Role != "replica" || st.PeerURL != "http://main.example" || !st.PlainHTTP {
		t.Fatalf("status %+v", st)
	}

	if err := a.Forget(ctx, "r1"); err != nil {
		t.Fatalf("Forget: %v", err)
	}
	if err := a.Forget(ctx, "nobody"); err != nil {
		t.Fatalf("Forget of an unknown id: %v", err)
	}
	if err := a.Store().Settings().Set(ctx, "sync.peer_url", ""); err != nil {
		t.Fatalf("Set: %v", err)
	}
	if st := a.Status(); st.Role != "main" || len(st.Replicas) != 0 {
		t.Fatalf("after the promotion: %+v", st)
	}
}

func TestReloadSettingsRebuildsTheForwarder(t *testing.T) {
	ctx := context.Background()
	a := newTestApp(t)
	before := a.fwd.forwarder()
	if err := a.Store().Settings().SetInternal(ctx, "upstreams", "10.9.9.9:53"); err != nil {
		t.Fatalf("SetInternal: %v", err)
	}
	if err := a.ReloadSettings(ctx); err != nil {
		t.Fatalf("ReloadSettings: %v", err)
	}
	if a.fwd.forwarder() == before {
		t.Fatal("ReloadSettings left the previous forwarder serving")
	}
}

func TestAppAnswersTheReplicaHooks(t *testing.T) {
	ctx := context.Background()
	a := newTestApp(t)
	// The first entry is a real pairing, which is also where the key these
	// hooks ask about comes from: nobody designates one by hand.
	mustAppPair(t, a, "r-ip", "10.0.0.6:53")
	syncKey := a.Status().SyncKey
	if syncKey == "" {
		t.Fatal("pairing designated no sync key; there is nothing for these hooks to match on")
	}

	now := time.Now().UnixMilli()
	registerReplicas(t, a, map[string]api.Replica{
		"r-host":  {DNSAddr: "localhost:53", LastSeen: now},
		"r-stale": {DNSAddr: "10.0.0.9:53", LastSeen: now - int64(10*time.Minute/time.Millisecond)},
	})

	ip := netip.MustParseAddr("10.0.0.6")
	if !a.replicaMayTransfer(syncKey, ip) {
		t.Error("a registered replica signing with the sync key was not admitted")
	}
	// Stale is not a reason to refuse data: a box catching up after an
	// outage is exactly the one that looks stale.
	if !a.replicaMayTransfer(syncKey, netip.MustParseAddr("10.0.0.9")) {
		t.Error("a stale replica was refused its transfer")
	}
	if a.replicaMayTransfer(syncKey, netip.MustParseAddr("127.0.0.1")) {
		t.Error("a replica registered by hostname matched an address: the gate resolved a name")
	}
	if a.replicaMayTransfer(dns.CanonicalName("other.example"), ip) {
		t.Error("a key the main has not designated was admitted")
	}
	if a.replicaMayTransfer("", ip) {
		t.Error("an unsigned request's empty key name was admitted")
	}

	targets, err := a.replicaNotifyTargets(ctx)
	if err != nil {
		t.Fatalf("replicaNotifyTargets: %v", err)
	}
	got := map[string]string{}
	for _, tgt := range targets {
		got[tgt.Addr()] = tgt.Key
	}
	if len(got) != 2 || got["10.0.0.6:53"] != syncKey || got["localhost:53"] != syncKey {
		t.Fatalf("notify targets = %v, want 10.0.0.6:53 and localhost:53 under %s", got, syncKey)
	}

	// With no key designated there is nothing to sign with, and nothing on
	// the replica side that follows this main's zones.
	mustSetting(t, a, "sync.tsig_key_id", "0")
	if a.replicaMayTransfer(syncKey, ip) {
		t.Error("a transfer was admitted with no sync key designated")
	}
	targets, err = a.replicaNotifyTargets(ctx)
	if err != nil {
		t.Fatalf("replicaNotifyTargets: %v", err)
	}
	if len(targets) != 0 {
		t.Errorf("notify targets = %v with no sync key designated, want none", targets)
	}
}

func registerReplicas(t *testing.T, a *App, reps map[string]api.Replica) {
	t.Helper()
	all := map[string]json.RawMessage{}
	row, _, err := a.Store().Settings().Get(context.Background(), "sync.replicas")
	if err != nil {
		t.Fatalf("Get(sync.replicas): %v", err)
	}
	if row != "" {
		if err := json.Unmarshal([]byte(row), &all); err != nil {
			t.Fatalf("sync.replicas is %q: %v", row, err)
		}
	}
	for id, r := range reps {
		r.InstanceID = id
		raw, err := json.Marshal(r)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		all[id] = raw
	}
	raw, err := json.Marshal(all)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	mustSetting(t, a, "sync.replicas", string(raw))
}

func mustSetting(t *testing.T, a *App, key, value string) {
	t.Helper()
	if err := a.Store().Settings().SetInternal(context.Background(), key, value); err != nil {
		t.Fatalf("SetInternal(%s): %v", key, err)
	}
}

// mustAppPair spends a fresh code on one replica through the two methods the pairing
// endpoints call.
func mustAppPair(t *testing.T, a *App, instanceID, dnsAddr string) {
	t.Helper()
	ctx := t.Context()
	code, _, err := a.NewPairingCode(ctx)
	if err != nil {
		t.Fatalf("NewPairingCode: %v", err)
	}
	if _, err := a.Pair(ctx, api.PairRequest{Code: code, InstanceID: instanceID, DNSAddr: dnsAddr}); err != nil {
		t.Fatalf("Pair(%s): %v", instanceID, err)
	}
}

var syncKeyNamePattern = regexp.MustCompile(`^sync-[a-z2-7]{6}\.$`)

func TestPairCreatesTheSyncKeyOnce(t *testing.T) {
	ctx := t.Context()
	a := newTestApp(t)
	if got := mustGetSetting(t, a, "sync.tsig_key_id"); got != "0" {
		t.Fatalf("a fresh box designates sync.tsig_key_id %q, want 0: this test cannot tell a created key from a seeded one", got)
	}

	mustAppPair(t, a, "r-one", "10.0.0.6:53")
	first := syncKeyID(t, a)
	if first == 0 {
		t.Fatal("pairing designated no sync key; the replica would transfer nothing")
	}
	k, found, err := a.Store().TSIGKeys().Get(ctx, first)
	if err != nil || !found {
		t.Fatalf("the designated key %d: found=%v err=%v", first, found, err)
	}
	if !syncKeyNamePattern.MatchString(k.Name) {
		t.Errorf("the sync key is named %q, want sync-<six lowercase base32 chars>.", k.Name)
	}
	if k.Algorithm != dns.HmacSHA256 {
		t.Errorf("the sync key signs with %q, want %q", k.Algorithm, dns.HmacSHA256)
	}
	if raw, err := base64.StdEncoding.DecodeString(k.Secret); err != nil || len(raw) != 32 {
		t.Errorf("the sync key's secret is %d base64 bytes (err %v), want 32", len(raw), err)
	}
	if s := a.Status(); s.SyncKey != k.Name {
		t.Errorf("GET /sync/status reports sync_key %q, want %q", s.SyncKey, k.Name)
	}

	mustAppPair(t, a, "r-two", "10.0.0.7:53")
	if second := syncKeyID(t, a); second != first {
		t.Errorf("the second pairing designated key %d, want the first's %d", second, first)
	}
	keys, err := a.Store().TSIGKeys().List(ctx)
	if err != nil {
		t.Fatalf("TSIGKeys().List: %v", err)
	}
	if len(keys) != 1 {
		t.Errorf("the main holds %d TSIG keys after two pairings, want the one it made", len(keys))
	}

	mustSetting(t, a, "sync.tsig_key_id", "424242")
	mustAppPair(t, a, "r-three", "10.0.0.8:53")
	third := syncKeyID(t, a)
	if third == 0 || third == 424242 {
		t.Fatalf("pairing with sync.tsig_key_id naming no key left key %d designated, want a new one", third)
	}
	if _, found, err := a.Store().TSIGKeys().Get(ctx, third); err != nil || !found {
		t.Errorf("the replacement key %d: found=%v err=%v", third, found, err)
	}
}

// syncKeyID is the key sync.tsig_key_id designates.
func syncKeyID(t *testing.T, a *App) int64 {
	t.Helper()
	raw := mustGetSetting(t, a, "sync.tsig_key_id")
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		t.Fatalf("sync.tsig_key_id is %q: %v", raw, err)
	}
	return id
}

func TestPairMovesTheConfigVersion(t *testing.T) {
	ctx := t.Context()
	a := newTestApp(t)
	before, err := a.Store().Settings().ConfigVersion(ctx)
	if err != nil {
		t.Fatalf("ConfigVersion: %v", err)
	}
	mustAppPair(t, a, "r-one", "10.0.0.6:53")
	after, err := a.Store().Settings().ConfigVersion(ctx)
	if err != nil {
		t.Fatalf("ConfigVersion: %v", err)
	}
	if after-before != 2 {
		t.Fatalf("config_version moved by %d over the first pairing, want 2: the key created and the key designated", after-before)
	}
}

func TestDNSPortFollowsTheListener(t *testing.T) {
	// A reserved port rather than a literal, for replicaConfig's reason: a
	// fixed DNS port is one another process on the machine can be holding.
	a := newTestAppWith(t, replicaConfig(t))
	_, port, err := net.SplitHostPort(a.DNSAddr())
	if err != nil {
		t.Fatalf("DNSAddr %q: %v", a.DNSAddr(), err)
	}
	want, err := strconv.Atoi(port)
	if err != nil {
		t.Fatalf("port %q: %v", port, err)
	}
	if got := a.DNSPort(); got != want {
		t.Errorf("DNSPort() = %d, want the %d it is listening on", got, want)
	}

	for _, listen := range [][]string{nil, {"[::]"}, {"127.0.0.1:domain"}} {
		if got := (&App{cfg: &config.Config{DNSListen: listen}}).DNSPort(); got != 53 {
			t.Errorf("DNSPort() = %d with dns_listen %q, want 53", got, listen)
		}
	}
}

func TestASyncedTableWriteDoesNotReconcileTheSettings(t *testing.T) {
	ctx := context.Background()
	a := newTestApp(t, withUpstreams(mockDNS(t, answerA("9.9.9.9"))))

	// A settings write first: it is what a reconcile is for, and it leaves
	// the watcher holding a snapshot to compare the next wake against.
	first := a.fwd.forwarder()
	if err := a.Store().Settings().Set(ctx, "upstreams", "10.9.9.9:53"); err != nil {
		t.Fatalf("Set: %v", err)
	}
	waitFor(t, "the forwarder to be rebuilt for a settings write", func() bool {
		return a.fwd.forwarder() != first
	})

	before := a.fwd.forwarder()
	passes := a.settingsPasses.Load()
	if _, err := a.Store().Clients().AddGroup(ctx, "kids"); err != nil {
		t.Fatalf("AddGroup: %v", err)
	}
	waitFor(t, "the settings watcher to finish the pass a group add woke it for", func() bool {
		return a.settingsPasses.Load() > passes
	})
	if a.fwd.forwarder() != before {
		t.Fatal("a group add rebuilt the forwarder; nothing it wrote is a setting")
	}
}

func TestAGroupWriteRecompilesTheRulesets(t *testing.T) {
	ctx := context.Background()
	const blocked = "ads.example.com"
	listSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("0.0.0.0 " + blocked + "\n"))
	}))
	t.Cleanup(listSrv.Close)

	a := newTestApp(t, withUpstreams(mockDNS(t, answerA("9.9.9.9"))), withLoopbackLists())
	lid, err := a.Store().Filters().AddList(ctx, store.List{URL: listSrv.URL, Kind: "block", Enabled: true})
	if err != nil {
		t.Fatalf("AddList: %v", err)
	}
	// Downloaded before the group exists, so what the assertions below turn
	// on is the ruleset being rebuilt and not the copy being fetched.
	if err := a.RefreshFilters(ctx); err != nil {
		t.Fatalf("RefreshFilters: %v", err)
	}

	token := writeAPIToken(t, a)
	base := httpURL(t, a) + "/api/v1"
	code, body := apiPost(t, base+"/groups", token,
		`{"name":"kids","list_ids":[`+strconv.FormatInt(lid, 10)+`]}`)
	if code != http.StatusCreated {
		t.Fatalf("POST /groups = %d %s", code, body)
	}
	var created struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &created); err != nil || created.ID == 0 {
		t.Fatalf("POST /groups body %q: %v", body, err)
	}
	code, body = apiPost(t, base+"/clients", token,
		`{"name":"laptop","matcher":"127.0.0.1","group_id":`+strconv.FormatInt(created.ID, 10)+`}`)
	if code != http.StatusCreated {
		t.Fatalf("POST /clients = %d %s", code, body)
	}

	if got := digA(t, a.DNSAddr(), blocked); got != "0.0.0.0" {
		t.Fatalf("%s answers %s for a client in a group subscribed to a list that blocks it, want 0.0.0.0", blocked, got)
	}

	code, body = apiSend(t, http.MethodPatch, base+"/groups/"+strconv.FormatInt(created.ID, 10),
		token, `{"enabled":false}`)
	if code != http.StatusNoContent {
		t.Fatalf("PATCH /groups = %d %s", code, body)
	}
	if got := digA(t, a.DNSAddr(), blocked); got != "9.9.9.9" {
		t.Fatalf("%s answers %s after its group was disabled, want the upstream's 9.9.9.9", blocked, got)
	}
}
