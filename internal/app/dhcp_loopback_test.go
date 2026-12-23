package app

import (
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/config"
	"github.com/aloks98/dnsaur/internal/dhcp"
	"github.com/aloks98/dnsaur/internal/dhcp/keatest"
	"github.com/aloks98/dnsaur/internal/store"
)

// DHCP end to end: a main and a replica, both real Apps with a real engine socket
// each, in one process.

// keaFake is a fake kea-dhcp4 on a unix socket: it answers what the manager
// asks and records every Dhcp4 object it was given.
type keaFake struct {
	srv *keatest.Server

	mu      sync.Mutex
	leases  []dhcp.Lease
	configs []map[string]any
	reject  string
}

func newKeaFake(t *testing.T) *keaFake {
	t.Helper()
	f := &keaFake{srv: keatest.NewServer(t)}
	f.srv.Handle("version-get", func(json.RawMessage) dhcp.Response {
		return dhcp.Response{Text: "2.6.3"}
	})
	f.srv.Handle("config-get", func(json.RawMessage) dhcp.Response {
		return dhcp.Response{Arguments: json.RawMessage(
			`{"Dhcp4":{"hooks-libraries":[{"library":"/usr/lib/kea/hooks/libdhcp_lease_cmds.so"}]}}`)}
	})
	f.srv.Handle("config-set", func(args json.RawMessage) dhcp.Response {
		var body struct {
			Dhcp4 map[string]any `json:"Dhcp4"`
		}
		if err := json.Unmarshal(args, &body); err != nil {
			return dhcp.Response{Result: 1, Text: err.Error()}
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.reject != "" {
			// Kea's own shape for a config it will not run: it answered,
			// with a no, and it stays on the configuration it had.
			return dhcp.Response{Result: 1, Text: f.reject}
		}
		f.configs = append(f.configs, body.Dhcp4)
		return dhcp.Response{Text: "Configuration successful."}
	})
	f.srv.Handle("lease4-get-page", func(json.RawMessage) dhcp.Response {
		f.mu.Lock()
		defer f.mu.Unlock()
		page, err := json.Marshal(map[string]any{"leases": f.leases})
		if err != nil {
			return dhcp.Response{Result: 1, Text: err.Error()}
		}
		return dhcp.Response{Arguments: page}
	})
	f.srv.Handle("status-get", func(json.RawMessage) dhcp.Response {
		return dhcp.Response{Arguments: json.RawMessage(`{"uptime": 42}`)}
	})
	return f
}

func (f *keaFake) serve(leases ...dhcp.Lease) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.leases = leases
}

// last is the configuration this engine is running, and fails the test if it
// has never been given one.
func (f *keaFake) last(t *testing.T) map[string]any {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.configs) == 0 {
		t.Fatal("the engine was never sent a configuration")
	}
	return f.configs[len(f.configs)-1]
}

// refuse makes every config-set from here on come back with why, the way an engine
// that cannot load a hook library or bind an interface does.
func (f *keaFake) refuse(why string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reject = why
}

func (f *keaFake) renders() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.configs)
}

// dhcpBox is a config bound to host with an engine socket of its own.
func dhcpBox(t *testing.T, host string) (*config.Config, *keaFake) {
	t.Helper()
	fake := newKeaFake(t)
	cfg := boxConfig(t, host)
	cfg.KeaSocket = fake.srv.Socket()
	return cfg, fake
}

// dhcpStarted waits for the manager's first discovery, render and poll.
func dhcpStarted(t *testing.T, a *App) {
	t.Helper()
	select {
	case <-a.dhcpReady:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for the dhcp engine manager to start")
	}
}

func haOf(t *testing.T, cfg map[string]any) map[string]any {
	t.Helper()
	hooks, _ := cfg["hooks-libraries"].([]any)
	for _, h := range hooks {
		hook, _ := h.(map[string]any)
		lib, _ := hook["library"].(string)
		if filepath.Base(lib) != "libdhcp_ha.so" {
			continue
		}
		params, _ := hook["parameters"].(map[string]any)
		relationships, _ := params["high-availability"].([]any)
		if len(relationships) != 1 {
			t.Fatalf("the ha hook carries %d relationships, want one hot-standby pair", len(relationships))
		}
		ha, _ := relationships[0].(map[string]any)
		return ha
	}
	return nil
}

func TestDHCPPairRendersFromThePairing(t *testing.T) {
	ctx := t.Context()
	pub := mockDNS(t, answerA("9.9.9.9"))

	mainCfg, mainKea := dhcpBox(t, "127.0.0.1")
	main := newTestAppWith(t, mainCfg, withUpstreams(pub),
		withSetting("dhcp.domain", "home.lan"))
	replicaCfg, replicaKea := dhcpBox(t, "127.0.0.2")
	// An hour between the replica's own config pulls, so its background loop
	// can overlap the pulls this test drives at most once.
	replica := newTestAppWith(t, replicaCfg, withUpstreams(pub),
		withSetting("sync.interval_seconds", "3600"))

	dhcpStarted(t, main)
	dhcpStarted(t, replica)
	mainID := mustGetSetting(t, main, "instance.id")
	replicaID := mustGetSetting(t, replica, "instance.id")

	// Before the pairing: a single box runs plain Kea. Rendered at start,
	// because that is when Manager.Start renders.
	if ha := haOf(t, mainKea.last(t)); ha != nil {
		t.Fatalf("an unpaired main rendered an HA section: %v", ha)
	}

	mustSetMany(t, replica, map[string]string{"sync.primary_dns": main.DNSAddr()})
	mustFollow(t, replica, main)
	token := writeAPIToken(t, main)

	code, body := apiPost(t, httpURL(t, main)+"/api/v1/dhcp/scopes", token,
		`{"name":"lan","cidr":"192.168.7.0/24","pools":[{"start":"192.168.7.100",`+
			`"end":"192.168.7.200"}],"gateway":"192.168.7.1","enabled":true}`)
	if code != http.StatusCreated {
		t.Fatalf("POST /dhcp/scopes on the main = %d %q, want 201", code, body)
	}
	var scope struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &scope); err != nil || scope.ID == 0 {
		t.Fatalf("POST /dhcp/scopes answered %q: %v", body, err)
	}
	if got := mustGetSetting(t, main, "dhcp.ha_standby"); got != replicaID {
		t.Fatalf("the main chose standby %q, want its one registered replica %q", got, replicaID)
	}
	if got := mustGetSetting(t, main, "dhcp.ha_primary"); got != mainID {
		t.Fatalf("the main recorded primary %q, want its own instance.id %q", got, mainID)
	}

	// Applying the updated bundle triggers a render on the replica.
	mustPull(t, replica)
	if got := mustGetSetting(t, replica, "dhcp.ha_standby"); got != replicaID {
		t.Fatalf("the replica reads standby %q, want its own id %q — the setting did not travel", got, replicaID)
	}

	mainHA, replicaHA := haOf(t, mainKea.last(t)), haOf(t, replicaKea.last(t))
	if mainHA == nil || replicaHA == nil {
		t.Fatalf("one box rendered no HA section: main=%v replica=%v", mainHA, replicaHA)
	}
	// The hook's own requirement: the same peers, in the same order, under
	// the same names, on both boxes.
	if !reflect.DeepEqual(mainHA["peers"], replicaHA["peers"]) {
		t.Fatalf("the two boxes rendered different HA peers:\n  main:    %v\n  replica: %v",
			mainHA["peers"], replicaHA["peers"])
	}
	// And the one thing that must differ, or both Keas believe they are the
	// same server.
	if mainHA["this-server-name"] != mainID || replicaHA["this-server-name"] != replicaID {
		t.Fatalf("this-server-name = %q on the main and %q on the replica, want %q and %q",
			mainHA["this-server-name"], replicaHA["this-server-name"], mainID, replicaID)
	}
	peers, _ := mainHA["peers"].([]any)
	if len(peers) != 2 {
		t.Fatalf("the pair has %d peers, want two", len(peers))
	}
	primary, _ := peers[0].(map[string]any)
	standby, _ := peers[1].(map[string]any)
	if primary["name"] != mainID || primary["role"] != "primary" {
		t.Errorf("first peer = %v, want the main as primary", primary)
	}
	if standby["name"] != replicaID || standby["role"] != "standby" {
		t.Errorf("second peer = %v, want the replica as standby", standby)
	}
	if primary["url"] != "http://127.0.0.1:8000/" || standby["url"] != "http://127.0.0.2:8000/" {
		t.Errorf("peer urls = %q and %q, want each box's own DNS host on the ha port",
			primary["url"], standby["url"])
	}

	// Both peers must advertise the same DNS servers in the same order.
	want := "127.0.0.1, 127.0.0.2"
	if got := dnsServersOf(t, mainKea.last(t)); got != want {
		t.Errorf("the main hands out %q, want %q", got, want)
	}
	if got := dnsServersOf(t, replicaKea.last(t)); got != want {
		t.Errorf("the replica hands out %q, want %q", got, want)
	}
	// And the scope itself travelled, or the replica is a DHCP server with
	// nothing to serve.
	if subnets, _ := replicaKea.last(t)["subnet4"].([]any); len(subnets) != 1 {
		t.Fatalf("the replica rendered %d subnets, want the main's one", len(subnets))
	}

	mainKea.serve(dhcp.Lease{
		IP: "192.168.7.120", MAC: "aa:bb:cc:dd:ee:11", Hostname: "nas",
		SubnetID: scope.ID, CLTT: 4_000_000_000, ValidLft: 3600,
	})
	if err := main.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the main's engine: %v", err)
	}
	if _, held := main.dhcp.Table().ByIP(netip.MustParseAddr("192.168.7.120")); !held {
		t.Fatal("the main's table does not hold the lease its own engine served")
	}
	mustPull(t, replica)
	if err := replica.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the replica's engine: %v", err)
	}
	if _, held := replica.dhcp.Table().ByIP(netip.MustParseAddr("192.168.7.120")); held {
		t.Fatal("the replica holds a lease its own engine never served; leases are not synced by dnsaur")
	}
	replicaKea.serve(dhcp.Lease{
		IP: "192.168.7.120", MAC: "aa:bb:cc:dd:ee:11", Hostname: "nas",
		SubnetID: scope.ID, CLTT: 4_000_000_000, ValidLft: 3600,
	})
	if err := replica.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the replica's engine: %v", err)
	}
	if _, held := replica.dhcp.Table().ByIP(netip.MustParseAddr("192.168.7.120")); !held {
		t.Fatal("the replica's own poll did not pick the lease up")
	}

	// A forgotten replica leaves the pair on the next render.
	code, body = apiSend(t, http.MethodDelete,
		httpURL(t, main)+"/api/v1/sync/replicas/"+replicaID, token, "")
	if code != http.StatusNoContent {
		t.Fatalf("DELETE /sync/replicas/%s = %d %q, want 204", replicaID, code, body)
	}
	if err := main.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the main after the replica was forgotten: %v", err)
	}
	if ha := haOf(t, mainKea.last(t)); ha != nil {
		t.Fatalf("the main still renders an HA section after forgetting its only replica: %v", ha)
	}
	if got := mustGetSetting(t, main, "dhcp.ha_standby"); got != "" {
		t.Fatalf("dhcp.ha_standby is %q after the replica was forgotten, want it cleared", got)
	}
	if err := replica.replica.PullOnce(ctx); err == nil {
		t.Fatal("a forgotten replica pulled; the premise of the line above is gone")
	}
	if got := dnsServersOf(t, mainKea.last(t)); got != "127.0.0.1" {
		t.Errorf("the unpaired main hands out %q, want its own address alone", got)
	}

	if err := replica.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the forgotten replica: %v", err)
	}
	if ha := haOf(t, replicaKea.last(t)); ha != nil {
		t.Fatalf("a replica whose pull was refused still renders an HA section: %v", ha)
	}
	if got := dnsServersOf(t, replicaKea.last(t)); got != "127.0.0.2" {
		t.Errorf("the forgotten replica hands out %q, want its own address alone", got)
	}
	if err := replica.Store().Settings().SetInternal(ctx, "sync.last_error", ""); err != nil {
		t.Fatalf("clearing sync.last_error: %v", err)
	}
	if err := replica.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the replica after a pull that worked: %v", err)
	}
	if ha := haOf(t, replicaKea.last(t)); ha == nil {
		t.Error("a replica whose last pull worked renders no HA section; the pair does not come back")
	}
}

func TestDHCPRendersOnlyWhatChanged(t *testing.T) {
	pub := mockDNS(t, answerA("127.0.0.1"))
	cfg, kea := dhcpBox(t, "127.0.0.1")
	a := newTestAppWith(t, cfg, withUpstreams(pub), withScope(t, store.Scope{
		Name: "lan", CIDR: "192.168.7.0/24",
		Pools:   []store.Pool{{Start: "192.168.7.100", End: "192.168.7.200"}},
		Enabled: true, MatchClientID: true,
	}))
	dhcpStarted(t, a)
	if got := kea.renders(); got != 1 {
		t.Fatalf("the engine was sent %d configurations at start, want one", got)
	}

	write := func(what string, values map[string]string) {
		t.Helper()
		before := a.settingsPasses.Load()
		mustSetMany(t, a, values)
		waitFor(t, what, func() bool { return a.settingsPasses.Load() > before })
	}

	write("a settings write DHCP has no opinion about", map[string]string{"blocking.mode": "nxdomain"})
	if got := kea.renders(); got != 1 {
		t.Fatalf("an unrelated settings write sent the engine %d more configurations, want none", got-1)
	}

	write("a settings write that changes what the engine is handed", map[string]string{"dhcp.domain": "home.lan"})
	if got := kea.renders(); got != 2 {
		t.Fatalf("dhcp.domain left the engine on %d configurations in total, want two", got)
	}
	if got := domainOf(t, kea.last(t)); got != "home.lan" {
		t.Fatalf("the engine hands out domain %q, want the one that was just set", got)
	}

	// The same value again is not a change, whatever else moved the version.
	write("a write that re-states what DHCP already renders",
		map[string]string{"dhcp.domain": "home.lan", "blocking.ttl": "45"})
	if got := kea.renders(); got != 2 {
		t.Fatalf("re-writing the same dhcp.domain sent the engine %d configurations, want two", got)
	}
	// And a local one that does reach the render.
	write("a serve.dhcp_interfaces write", map[string]string{"serve.dhcp_interfaces": "eth0"})
	if got := kea.renders(); got != 3 {
		t.Fatalf("serve.dhcp_interfaces left the engine on %d configurations, want three", got)
	}
}

func TestDHCPStandbyIsTheSmallestNonStaleReplica(t *testing.T) {
	ctx := t.Context()
	cfg, _ := dhcpBox(t, "127.0.0.1")
	a := newTestAppWith(t, cfg, withUpstreams(mockDNS(t, answerA("9.9.9.9"))))
	dhcpStarted(t, a)

	fresh := time.Now().UnixMilli()
	stale := time.Now().Add(-10 * time.Minute).UnixMilli()
	mustRegister(t, a, map[string]api.Replica{
		"AAA": {DNSAddr: "10.0.0.2:53", LastSeen: stale, DHCP: true},
		"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: fresh, DHCP: true},
		"CCC": {DNSAddr: "10.0.0.4:53", LastSeen: fresh, DHCP: true},
	})

	in, err := a.RenderInput(ctx)
	if err != nil {
		t.Fatalf("RenderInput: %v", err)
	}
	if len(in.Peers) != 2 {
		t.Fatalf("rendered %d peers, want the pair", len(in.Peers))
	}
	if got := in.Peers[1]; got.Name != "BBB" || got.URL != "http://10.0.0.3:8000/" || got.Role != "standby" {
		t.Fatalf("standby = %+v, want BBB at its own dns_addr host", got)
	}
	if err := a.dhcp.Apply(ctx); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := mustGetSetting(t, a, "dhcp.ha_standby"); got != "BBB" {
		t.Fatalf("dhcp.ha_standby = %q, want BBB — the choice has to travel in the bundle", got)
	}
	// The standby is the second advertised DNS server.
	if want := []string{"127.0.0.1", "10.0.0.3"}; !reflect.DeepEqual(in.DNSServers, want) {
		t.Fatalf("dns servers = %v, want %v", in.DNSServers, want)
	}

	// Every replica gone stale is a box with no partner, and both halves of
	// the recorded pair are cleared together.
	mustRegister(t, a, map[string]api.Replica{"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: stale, DHCP: true}})
	in, err = a.RenderInput(ctx)
	if err != nil {
		t.Fatalf("RenderInput: %v", err)
	}
	if len(in.Peers) != 0 {
		t.Fatalf("rendered %+v with nothing but stale replicas, want no pair", in.Peers)
	}
	if err := a.dhcp.Apply(ctx); err != nil {
		t.Fatalf("Apply with no partner left: %v", err)
	}
	if p, s := mustGetSetting(t, a, "dhcp.ha_primary"), mustGetSetting(t, a, "dhcp.ha_standby"); p != "" || s != "" {
		t.Fatalf("the recorded pair is {%q %q} with no partner left, want both cleared", p, s)
	}
}

func TestDHCPRefusesAPairWithNoAddressToPairOn(t *testing.T) {
	ctx := t.Context()
	cfg, kea := dhcpBox(t, "127.0.0.1")
	_, port, err := net.SplitHostPort(cfg.DNSListen[0])
	if err != nil {
		t.Fatal(err)
	}
	// The default shape: a port and every interface.
	cfg.DNSListen = []string{":" + port}
	// Explicit DNS servers isolate the missing peer address error.
	a := newTestAppWith(t, cfg, withUpstreams(mockDNS(t, answerA("9.9.9.9"))), withScope(t, store.Scope{
		Name: "lan", CIDR: "192.168.7.0/24",
		Pools:         []store.Pool{{Start: "192.168.7.100", End: "192.168.7.200"}},
		ClientOptions: store.ClientOptions{DNSServers: "192.168.7.1"}, Enabled: true, MatchClientID: true,
	}))
	dhcpStarted(t, a)
	// Unpaired it renders fine, which is what makes the refusal below about
	// the pair and not about the scope.
	if got := kea.renders(); got != 1 {
		t.Fatalf("an unpaired box on a wildcard listener sent %d configurations, want one", got)
	}

	mustRegister(t, a, map[string]api.Replica{
		"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: time.Now().UnixMilli(), DHCP: true},
	})
	if err := a.dhcp.Apply(ctx); err == nil {
		t.Fatal("a pair with no address to pair on rendered")
	}
	status := a.dhcp.Status()
	if status.Engine != "config rejected" {
		t.Fatalf("engine = %q (%q), want config rejected", status.Engine, status.Message)
	}
	// The message is what the operator acts on, so it names the setting, and what
	// that setting says now, and an address on this machine that would do instead.
	if !strings.Contains(status.Message, "dns_listen") {
		t.Errorf("message = %q, want it to name the setting to fix", status.Message)
	}
	if !strings.Contains(status.Message, cfg.DNSListen[0]) {
		t.Errorf("message = %q, want it to quote dns_listen's current value %q",
			status.Message, cfg.DNSListen[0])
	}
	if !strings.Contains(status.Message, "set one such as ") {
		t.Errorf("message = %q, want it to name an address this box holds", status.Message)
	}
	if id := mustGetSetting(t, a, "instance.id"); strings.Contains(status.Message, id) {
		t.Errorf("message = %q names an instance id, which is not something anyone can act on", status.Message)
	}
	if got := kea.renders(); got != 1 {
		t.Fatalf("the engine was sent %d configurations, want the one from before the pairing — "+
			"a configuration that cannot be built must never reach it", got)
	}
	if p, s := mustGetSetting(t, a, "dhcp.ha_primary"), mustGetSetting(t, a, "dhcp.ha_standby"); p != "" || s != "" {
		t.Errorf("the pair was published as {%q %q} from a render that was refused, want both empty", p, s)
	}
}

func TestDHCPStartDoesNotHoldUpTheListeners(t *testing.T) {
	cfg, kea := dhcpBox(t, "127.0.0.1")
	// An engine that reads the command and never answers, which is the one
	// failure a dial timeout does not cover.
	kea.srv.Hang()
	pub := mockDNS(t, answerA("9.9.9.9"))

	start := time.Now()
	a := newTestAppWith(t, cfg, withUpstreams(pub))
	if got := digA(t, a.DNSAddr(), "example.org"); got != "9.9.9.9" {
		t.Fatalf("the listener answers %q, want the upstream's address", got)
	}
	// The client's own timeout is five seconds per exchange; anything near
	// that means the listener waited for one.
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("starting and answering took %s with a hung engine; the listeners waited on it", elapsed)
	}
}

func TestDHCPReplicaNeedsAnAddressForItsMain(t *testing.T) {
	ctx := t.Context()
	cfg, _ := dhcpBox(t, "127.0.0.2")
	a := newTestAppWith(t, cfg, withUpstreams(mockDNS(t, answerA("9.9.9.9"))),
		withSetting("sync.peer_url", "http://main.lan"),
		withSetting("sync.token", "s3cr3t"))
	dhcpStarted(t, a)
	// The main named this box as its standby, and the choice travelled.
	id := mustGetSetting(t, a, "instance.id")
	mustSetMany(t, a, map[string]string{"dhcp.ha_primary": "the-main", "dhcp.ha_standby": id})

	in, err := a.RenderInput(ctx)
	if err != nil {
		t.Fatalf("RenderInput: %v", err)
	}
	if len(in.Peers) != 0 {
		t.Fatalf("rendered %+v from a peer url that names a host, want no pair", in.Peers)
	}
	// And with an address for it, the pair renders — so the refusal above is
	// about the name and not about the pairing.
	mustSetMany(t, a, map[string]string{"sync.primary_dns": "10.0.0.1:53"})
	in, err = a.RenderInput(ctx)
	if err != nil {
		t.Fatalf("RenderInput: %v", err)
	}
	if len(in.Peers) != 2 || in.Peers[0].URL != "http://10.0.0.1:8000/" {
		t.Fatalf("peers = %+v, want the pair on the override's address", in.Peers)
	}
	if want := []string{"10.0.0.1", "127.0.0.2"}; !reflect.DeepEqual(in.DNSServers, want) {
		t.Fatalf("dns servers = %v, want %v", in.DNSServers, want)
	}
}

// mustRegister writes the main's replica registry by hand.
func mustRegister(t *testing.T, a *App, replicas map[string]api.Replica) {
	t.Helper()
	raw, err := json.Marshal(replicas)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Store().Settings().SetInternal(t.Context(), "sync.replicas", string(raw)); err != nil {
		t.Fatalf("writing the replica registry: %v", err)
	}
}

// withScope puts a scope in the store before the box starts, so the first
// render has something in it.
func withScope(t *testing.T, sc store.Scope) testAppOption {
	t.Helper()
	return func(a *App, _ map[string]string) {
		if _, err := a.Store().DHCP().AddScope(t.Context(), sc); err != nil {
			t.Fatalf("AddScope(%s): %v", sc.Name, err)
		}
	}
}

// optionOf reads one rendered option out of the first subnet.
func optionOf(t *testing.T, cfg map[string]any, name string) string {
	t.Helper()
	subnets, _ := cfg["subnet4"].([]any)
	if len(subnets) == 0 {
		t.Fatalf("the configuration carries no subnets: %v", cfg)
	}
	subnet, _ := subnets[0].(map[string]any)
	options, _ := subnet["option-data"].([]any)
	for _, o := range options {
		option, _ := o.(map[string]any)
		if option["name"] == name {
			data, _ := option["data"].(string)
			return data
		}
	}
	return ""
}

func dnsServersOf(t *testing.T, cfg map[string]any) string {
	t.Helper()
	return optionOf(t, cfg, "domain-name-servers")
}

func domainOf(t *testing.T, cfg map[string]any) string {
	t.Helper()
	return optionOf(t, cfg, "domain-name")
}

func TestDHCPWriteDoesNotWaitOutAHungEngine(t *testing.T) {
	cfg, kea := dhcpBox(t, "127.0.0.1")
	a := newTestAppWith(t, cfg, withUpstreams(mockDNS(t, answerA("9.9.9.9"))))
	dhcpStarted(t, a)
	// From here the engine reads every command and never answers, which is
	// the failure a dial timeout does not cover.
	kea.srv.Hang()
	token := writeAPIToken(t, a)

	start := time.Now()
	code, body := apiPost(t, httpURL(t, a)+"/api/v1/dhcp/scopes", token,
		`{"name":"lan","cidr":"192.168.7.0/24","pools":[{"start":"192.168.7.100",`+
			`"end":"192.168.7.200"}],"dns_servers":"192.168.7.1","enabled":true}`)
	elapsed := time.Since(start)
	if code != http.StatusCreated {
		t.Fatalf("POST /dhcp/scopes = %d %q, want 201 — the row is stored whatever the engine says", code, body)
	}
	if elapsed > 20*time.Second {
		t.Fatalf("the write took %s against a hung engine; the api's wait on the render is unbounded", elapsed)
	}
	// And the state is on the dashboard, where an operator acts on it.
	if got := a.dhcp.Status().Engine; got == "ok" {
		t.Errorf("engine = %q after a render the engine never answered, want unreachable or config rejected", got)
	}
}

func TestDHCPPublishesThePairOnlyFromAnAcceptedRender(t *testing.T) {
	ctx := t.Context()
	cfg, kea := dhcpBox(t, "127.0.0.1")
	a := newTestAppWith(t, cfg, withUpstreams(mockDNS(t, answerA("9.9.9.9"))), withScope(t, store.Scope{
		Name: "lan", CIDR: "192.168.7.0/24",
		Pools:         []store.Pool{{Start: "192.168.7.100", End: "192.168.7.200"}},
		ClientOptions: store.ClientOptions{DNSServers: "192.168.7.1"}, Enabled: true, MatchClientID: true,
	}))
	dhcpStarted(t, a)
	mustRegister(t, a, map[string]api.Replica{
		"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: time.Now().UnixMilli(), DHCP: true},
	})

	kea.refuse("hooks-libraries: cannot open '/usr/lib/kea/hooks/libdhcp_ha.so'")
	if err := a.dhcp.Apply(ctx); err == nil {
		t.Fatal("the engine refused the configuration and Apply reported success")
	}
	if status := a.dhcp.Status(); status.Engine != "config rejected" {
		t.Fatalf("engine = %q (%q), want config rejected", status.Engine, status.Message)
	}
	if p, s := mustGetSetting(t, a, "dhcp.ha_primary"), mustGetSetting(t, a, "dhcp.ha_standby"); p != "" || s != "" {
		t.Fatalf("the pair was published as {%q %q} from a render the engine refused, want both empty — "+
			"a standby reading this would pair with an engine running a configuration without it", p, s)
	}

	// And once the engine takes it, the same choice is published and travels.
	kea.refuse("")
	if err := a.dhcp.Apply(ctx); err != nil {
		t.Fatalf("Apply against an engine that accepts: %v", err)
	}
	if got := mustGetSetting(t, a, "dhcp.ha_standby"); got != "BBB" {
		t.Errorf("dhcp.ha_standby = %q after an accepted render, want BBB", got)
	}
	if got, want := mustGetSetting(t, a, "dhcp.ha_primary"), mustGetSetting(t, a, "instance.id"); got != want {
		t.Errorf("dhcp.ha_primary = %q after an accepted render, want this box's own id %q", got, want)
	}
	if ha := haOf(t, kea.last(t)); ha == nil {
		t.Error("the accepted configuration carries no HA section")
	}
}

func TestDHCPPairConvergesOnTheLeasePoll(t *testing.T) {
	ctx := t.Context()
	pub := mockDNS(t, answerA("9.9.9.9"))
	cfg, kea := dhcpBox(t, "127.0.0.1")
	a := newTestAppWith(t, cfg, withUpstreams(pub), withScope(t, store.Scope{
		Name: "lan", CIDR: "192.168.7.0/24",
		Pools:         []store.Pool{{Start: "192.168.7.100", End: "192.168.7.200"}},
		ClientOptions: store.ClientOptions{DNSServers: "192.168.7.1"}, Enabled: true, MatchClientID: true,
	}))
	dhcpStarted(t, a)
	if got := kea.renders(); got != 1 {
		t.Fatalf("the engine was sent %d configurations at start, want one", got)
	}

	// A replica registers. Nothing else happens on this box — no settings
	// write, no API call, no bundle.
	mustRegister(t, a, map[string]api.Replica{
		"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: time.Now().UnixMilli(), DHCP: true},
	})
	if err := a.dhcp.Poll(ctx); err != nil {
		t.Fatalf("Poll after the pairing: %v", err)
	}
	ha := haOf(t, kea.last(t))
	if ha == nil {
		t.Fatal("the poll after a replica paired sent no HA section; the pair never reaches Kea")
	}
	peers, _ := ha["peers"].([]any)
	if len(peers) != 2 {
		t.Fatalf("the rendered pair has %d peers, want two", len(peers))
	}
	if standby, _ := peers[1].(map[string]any); standby["name"] != "BBB" {
		t.Errorf("the standby peer is %v, want the replica that just registered", standby)
	}
	if got := mustGetSetting(t, a, "dhcp.ha_standby"); got != "BBB" {
		t.Errorf("dhcp.ha_standby = %q after the poll rendered the pair, want BBB", got)
	}

	// An unchanged poll must not resend the active configuration.
	before := kea.renders()
	if err := a.dhcp.Poll(ctx); err != nil {
		t.Fatalf("Poll with nothing changed: %v", err)
	}
	if got := kea.renders(); got != before {
		t.Fatalf("a poll with nothing changed sent %d more configurations, want none", got-before)
	}

	// Forgotten — here by going stale, which is the same change to the pair
	// and the one an operator never makes.
	mustRegister(t, a, map[string]api.Replica{
		"BBB": {DNSAddr: "10.0.0.3:53", LastSeen: time.Now().Add(-10 * time.Minute).UnixMilli(), DHCP: true},
	})
	if err := a.dhcp.Poll(ctx); err != nil {
		t.Fatalf("Poll after the replica went stale: %v", err)
	}
	if ha := haOf(t, kea.last(t)); ha != nil {
		t.Fatalf("the poll after the standby went stale still renders a pair: %v", ha)
	}
	if p, s := mustGetSetting(t, a, "dhcp.ha_primary"), mustGetSetting(t, a, "dhcp.ha_standby"); p != "" || s != "" {
		t.Errorf("the recorded pair is {%q %q} with no partner left, want both cleared", p, s)
	}
}

func TestDHCPStandbyMustRunAnEngine(t *testing.T) {
	ctx := t.Context()
	pub := mockDNS(t, answerA("9.9.9.9"))
	mainCfg, mainKea := dhcpBox(t, "127.0.0.1")
	main := newTestAppWith(t, mainCfg, withUpstreams(pub), withScope(t, store.Scope{
		Name: "lan", CIDR: "192.168.7.0/24",
		Pools:         []store.Pool{{Start: "192.168.7.100", End: "192.168.7.200"}},
		ClientOptions: store.ClientOptions{DNSServers: "192.168.7.1"}, Enabled: true, MatchClientID: true,
	}))
	dhcpStarted(t, main)

	// A replica with no kea_socket: DHCP is off on that box entirely, which
	// is every install that does not run Kea.
	plain := newTestAppWith(t, boxConfig(t, "127.0.0.2"), withUpstreams(pub),
		withSetting("sync.interval_seconds", "3600"))
	mustSetMany(t, plain, map[string]string{"sync.primary_dns": main.DNSAddr()})
	mustFollow(t, plain, main)
	if err := main.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the main after a replica with no engine paired: %v", err)
	}
	if ha := haOf(t, mainKea.last(t)); ha != nil {
		t.Fatalf("the main paired with a replica that runs no engine: %v", ha)
	}
	if p, s := mustGetSetting(t, main, "dhcp.ha_primary"), mustGetSetting(t, main, "dhcp.ha_standby"); p != "" || s != "" {
		t.Fatalf("the recorded pair is {%q %q} with no eligible replica, want both cleared", p, s)
	}

	// And a second replica that does run one. It is the standby whatever its
	// instance id sorts as, because it is the only candidate.
	engineCfg, _ := dhcpBox(t, "127.0.0.3")
	engine := newTestAppWith(t, engineCfg, withUpstreams(pub),
		withSetting("sync.interval_seconds", "3600"))
	dhcpStarted(t, engine)
	mustSetMany(t, engine, map[string]string{"sync.primary_dns": main.DNSAddr()})
	mustFollow(t, engine, main)
	engineID := mustGetSetting(t, engine, "instance.id")

	if err := main.dhcp.Poll(ctx); err != nil {
		t.Fatalf("polling the main after a replica with an engine paired: %v", err)
	}
	ha := haOf(t, mainKea.last(t))
	if ha == nil {
		t.Fatal("the main renders no pair with an eligible replica registered")
	}
	peers, _ := ha["peers"].([]any)
	if len(peers) != 2 {
		t.Fatalf("the rendered pair has %d peers, want two", len(peers))
	}
	if standby, _ := peers[1].(map[string]any); standby["name"] != engineID {
		t.Errorf("the standby peer is %v, want the one replica that runs an engine (%s)", standby, engineID)
	}
	if got := mustGetSetting(t, main, "dhcp.ha_standby"); got != engineID {
		t.Errorf("dhcp.ha_standby = %q, want the replica with an engine %q", got, engineID)
	}
}
