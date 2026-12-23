package dhcp

import (
	"cmp"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
)

// ErrNoLocalAddress indicates a scope with no DNS override and no suitable local
// address.
var ErrNoLocalAddress = errors.New("set dns_servers, no local address is inside")

// ErrNoPeerHost indicates a wildcard listener where Kea HA requires a reachable peer
// address.
var ErrNoPeerHost = errors.New("HA pair needs a host in this box's dns_listen")

// controlSocketsFrom is the first Kea that spells the control socket
// "control-sockets", as a list.
var controlSocketsFrom = [3]int{2, 7, 2}

// clientClassesFrom is the first Kea that spells a pool's class as the
// "client-classes" list.
var clientClassesFrom = [3]int{3, 0, 0}

// Peer is one member of the HA pair as the hook wants it.
type Peer struct{ Name, URL, Role string }

// RenderInput is everything the engine's configuration is made of: the
// synced tables, the settings that back them, and the handful of local facts
// (socket, interfaces, hook directory, engine version, own address) that
// differ between the two boxes of a pair.
type RenderInput struct {
	Scopes       []store.Scope
	Reservations []store.Reservation
	// Classes are every class, whether or not a pool names one: a class
	// with no pool still hands its members what their scope leaves blank.
	Classes []store.Class

	// Domain and LeaseSeconds are the dhcp.domain and dhcp.lease_seconds
	// settings: what a scope that overrides neither gets.
	Domain       string
	LeaseSeconds int

	// Interfaces is serve.dhcp_interfaces; empty binds every interface.
	Interfaces []string
	// OwnListen is this box's first dns_listen entry, verbatim.
	OwnListen string
	// Socket is the bootstrap kea_socket path: the control socket as this box
	// reaches it.
	Socket       string
	EngineSocket string
	// HookDir is the directory config-get reported the engine's hooks in,
	// and KeaVersion what version-get reported.
	HookDir    string
	KeaVersion string

	// ThisServer is this box's instance id and Peers the pair, empty for a single
	// box, which gets no HA section at all.
	ThisServer string
	Peers      []Peer

	// DNSServers is the automatic domain-name-servers list in the order clients are
	// handed it — the same order on both boxes of a pair, which is what DHCP-level
	// failover needs from DNS.
	DNSServers []string
	LocalAddrs []netip.Prefix
}

// Render turns in into the Dhcp4 object Kea accepts on config-set.
func Render(in RenderInput) (map[string]any, error) {
	interfaces := in.Interfaces
	if len(interfaces) == 0 {
		interfaces = []string{"*"}
	}
	subnets, guards, err := renderSubnets(in)
	if err != nil {
		return nil, err
	}
	hooks, err := renderHooks(in)
	if err != nil {
		return nil, err
	}
	cfg := map[string]any{
		"interfaces-config": map[string]any{
			"interfaces":       anySlice(interfaces),
			"dhcp-socket-type": "raw",
		},
		"lease-database":  map[string]any{"type": "memfile", "persist": true},
		"valid-lifetime":  in.LeaseSeconds,
		"renew-timer":     renewTimer(in.LeaseSeconds),
		"rebind-timer":    rebindTimer(in.LeaseSeconds),
		"hooks-libraries": hooks,
		"subnet4":         subnets,
	}
	// The unix socket dnsaur itself talks over, under whichever key this engine
	// knows.
	socket := map[string]any{"socket-type": "unix", "socket-name": cmp.Or(in.EngineSocket, in.Socket)}
	if len(in.Classes) > 0 {
		classes, err := renderClasses(in.Classes)
		if err != nil {
			return nil, err
		}
		// The guards last: Kea evaluates classes in order, and member() can
		// only ask about a class already evaluated.
		cfg["client-classes"] = append(classes, guards...)
	}
	if atLeast(in.KeaVersion, controlSocketsFrom) {
		cfg["control-sockets"] = []any{socket}
	} else {
		cfg["control-socket"] = socket
	}
	return cfg, nil
}

// renderHooks lists lease_cmds always — dnsaur reads leases over it — and
// the HA hook only for a box that has a partner.
func renderHooks(in RenderInput) ([]any, error) {
	hooks := []any{map[string]any{"library": path.Join(in.HookDir, "libdhcp_lease_cmds.so")}}
	if len(in.Peers) == 0 {
		return hooks, nil
	}
	peers := make([]any, 0, len(in.Peers))
	for _, p := range in.Peers {
		// Both entries, not just this box's own: the pair is rendered
		// identically on both boxes, so a partner with no host is this
		// box's configuration to refuse as much as its own is.
		if u, err := url.Parse(p.URL); err != nil || u.Hostname() == "" {
			return nil, noPeerHost(in)
		}
		peers = append(peers, map[string]any{
			"name": p.Name, "url": p.URL, "role": p.Role, "auto-failover": true,
		})
	}
	return append(hooks, map[string]any{
		"library": path.Join(in.HookDir, "libdhcp_ha.so"),
		"parameters": map[string]any{"high-availability": []any{map[string]any{
			"this-server-name": in.ThisServer,
			"mode":             "hot-standby",
			// Kea's defaults except these two, which is what puts takeover
			// inside a minute.
			"heartbeat-delay":     10000,
			"max-response-delay":  60000,
			"max-ack-delay":       5000,
			"max-unacked-clients": 5,
			"peers":               peers,
		}}},
	}), nil
}

// noPeerHost is ErrNoPeerHost with the two things that make it actionable: what
// dns_listen says now, and an address on this machine that would work instead.
func noPeerHost(in RenderInput) error {
	if in.OwnListen == "" {
		return ErrNoPeerHost
	}
	detail := " (it is " + in.OwnListen + ")"
	if addr := suggestedHost(in); addr != "" {
		if _, port, err := net.SplitHostPort(in.OwnListen); err == nil {
			detail += "; set one such as " + net.JoinHostPort(addr, port)
		}
	}
	return fmt.Errorf("%w%s", ErrNoPeerHost, detail)
}

func suggestedHost(in RenderInput) string {
	for _, p := range in.LocalAddrs {
		if a := p.Addr().Unmap(); a.Is4() && !a.IsLoopback() {
			return a.String()
		}
	}
	return ""
}

// renderSubnets also returns the guard classes its pools name, one per
// scope that needs one, for Render to list after the operator's classes.
func renderSubnets(in RenderInput) ([]any, []any, error) {
	byScope := make(map[int64][]store.Reservation, len(in.Scopes))
	for _, r := range in.Reservations {
		byScope[r.ScopeID] = append(byScope[r.ScopeID], r)
	}
	classes := make(map[int64]store.Class, len(in.Classes))
	for _, c := range in.Classes {
		classes[c.ID] = c
	}
	subnets := make([]any, 0, len(in.Scopes))
	var guards []any
	for _, s := range in.Scopes {
		if !s.Enabled {
			continue
		}
		options, err := renderOptions(in, s)
		if err != nil {
			return nil, nil, err
		}
		subnet := map[string]any{"id": s.ID, "subnet": s.CIDR}
		// No pools at all is how Kea is told "reservations only": there is
		// no flag for it, and a pool the scope still carries is not one the
		// engine should be handing out of.
		if !s.ReservationsOnly && len(s.Pools) > 0 {
			pools, guard, err := renderPools(in.KeaVersion, s, classes)
			if err != nil {
				return nil, nil, err
			}
			subnet["pools"] = pools
			if guard != nil {
				guards = append(guards, guard)
			}
		}
		pxeFields(subnet, s.ClientOptions)
		// Kea's own default is true, so the key is rendered only to turn it
		// off: the scopes that asked for it are the ones the config names.
		if !s.MatchClientID {
			subnet["match-client-id"] = false
		}
		// A subnet that overrides the lifetime needs its own timers too:
		// left to inherit the global ones, a short-lease scope would tell
		// clients to renew after their lease had already expired.
		if s.LeaseSeconds > 0 {
			subnet["valid-lifetime"] = s.LeaseSeconds
			subnet["renew-timer"] = renewTimer(s.LeaseSeconds)
			subnet["rebind-timer"] = rebindTimer(s.LeaseSeconds)
		}
		if len(options) > 0 {
			subnet["option-data"] = options
		}
		if res := renderReservations(byScope[s.ID]); len(res) > 0 {
			subnet["reservations"] = res
		}
		subnets = append(subnets, subnet)
	}
	return subnets, guards, nil
}

// renderPools spells a scope's pools in the order the operator listed them.
func renderPools(version string, s store.Scope, classes map[int64]store.Class) ([]any, map[string]any, error) {
	var owners []store.Class
	for _, p := range s.Pools {
		if p.ClassID == 0 {
			continue
		}
		c, ok := classes[p.ClassID]
		if !ok {
			return nil, nil, fmt.Errorf("pool %s-%s names class %d, which does not exist", p.Start, p.End, p.ClassID)
		}
		if !slices.ContainsFunc(owners, func(o store.Class) bool { return o.ID == c.ID }) {
			owners = append(owners, c)
		}
	}
	var guard map[string]any
	if len(owners) > 0 && slices.ContainsFunc(s.Pools, func(p store.Pool) bool { return p.ClassID == 0 }) {
		slices.SortFunc(owners, func(a, b store.Class) int { return cmp.Compare(a.ID, b.ID) })
		tests := make([]string, len(owners))
		for i, c := range owners {
			// Inside single quotes, which Kea gives no way to escape.
			if strings.Contains(c.Name, "'") {
				return nil, nil, fmt.Errorf("class %s: a name with ' cannot be rendered", c.Name)
			}
			tests[i] = "not member('" + c.Name + "')"
		}
		guard = map[string]any{
			"name": fmt.Sprintf("dnsaur-open-%d", s.ID),
			"test": strings.Join(tests, " and "),
		}
	}
	out := make([]any, 0, len(s.Pools))
	for _, p := range s.Pools {
		pool := map[string]any{"pool": p.Start + " - " + p.End}
		switch c := classes[p.ClassID]; {
		case p.ClassID != 0:
			poolClass(pool, version, c.Name)
			if options := renderClientOptions(c.ClientOptions, c.DNSServers, c.Domain); len(options) > 0 {
				pool["option-data"] = options
			}
		case guard != nil:
			poolClass(pool, version, guard["name"].(string))
		}
		out = append(out, pool)
	}
	return out, guard, nil
}

// poolClass restricts a pool to one class, under whichever key this engine
// knows.
func poolClass(pool map[string]any, version, name string) {
	if atLeast(version, clientClassesFrom) {
		pool["client-classes"] = []any{name}
		return
	}
	pool["client-class"] = name
}

// renderClasses is one client-classes entry per class, in id order so the output
// does not depend on the order the store read them in.
func renderClasses(cs []store.Class) ([]any, error) {
	cs = slices.Clone(cs)
	slices.SortFunc(cs, func(a, b store.Class) int { return cmp.Compare(a.ID, b.ID) })
	out := make([]any, 0, len(cs))
	for _, c := range cs {
		test, err := classTest(c.Matchers)
		if err != nil {
			return nil, fmt.Errorf("class %s: %w", c.Name, err)
		}
		class := map[string]any{"name": c.Name, "test": test}
		if options := renderClientOptions(c.ClientOptions, c.DNSServers, c.Domain); len(options) > 0 {
			class["option-data"] = options
		}
		// The fixed header fields are not options, and a class's win over
		// the subnet's (Kea sets them from the classes after the subnet), so
		// a class with no pool still boots its members from its own file.
		pxeFields(class, c.ClientOptions)
		out = append(out, class)
	}
	return out, nil
}

// classTest spells one class's matchers as a Kea evaluation expression.
func classTest(matchers []string) (string, error) {
	parts := make([]string, 0, len(matchers))
	for _, m := range matchers {
		kind, value, _ := strings.Cut(m, ":")
		switch {
		case kind == "mac" && value != "":
			parts = append(parts, fmt.Sprintf("substring(pkt4.mac,0,%d) == 0x%s",
				(len(value)+1)/3, strings.ReplaceAll(value, ":", "")))
		case kind == "vendor" && value != "" && !strings.Contains(value, "'"):
			parts = append(parts, fmt.Sprintf("substring(option[60].text,0,%d) == '%s'", len(value), value))
		default:
			return "", fmt.Errorf("matcher %q cannot be rendered", m)
		}
	}
	if len(parts) == 0 {
		return "", errors.New("no matchers")
	}
	return strings.Join(parts, " or "), nil
}

// pxeFields sets PXE's three fixed fields on a subnet or a class, each only
// when it has a value.
func pxeFields(into map[string]any, o store.ClientOptions) {
	if o.NextServer != "" {
		into["next-server"] = o.NextServer
	}
	if o.ServerHostname != "" {
		into["server-hostname"] = o.ServerHostname
	}
	if o.BootFile != "" {
		into["boot-file-name"] = o.BootFile
	}
}

// renderOptions builds scope options using the configured DNS and domain defaults.
func renderOptions(in RenderInput, s store.Scope) ([]any, error) {
	var options []any
	if s.Gateway != "" {
		options = append(options, option("routers", s.Gateway))
	}
	servers, err := dnsServers(in, s)
	if err != nil {
		return nil, err
	}
	return append(options, renderClientOptions(s.ClientOptions, servers, cmp.Or(s.Domain, in.Domain))...), nil
}

// renderClientOptions emits an option only when it has a value: Kea reads an empty
// option-data entry as an error, not as "hand out nothing".
func renderClientOptions(o store.ClientOptions, dnsServers, domain string) []any {
	var options []any
	if dnsServers != "" {
		options = append(options, option("domain-name-servers", dnsServers))
	}
	if domain != "" {
		options = append(options, option("domain-name", domain))
	}
	if o.DomainSearch != "" {
		options = append(options, option("domain-search", o.DomainSearch))
	}
	if o.NTPServers != "" {
		options = append(options, option("ntp-servers", o.NTPServers))
	}
	if len(o.StaticRoutes) > 0 {
		options = append(options, option("classless-static-route", staticRoutes(o.StaticRoutes)))
	}
	// Last, and in the order they were typed: these are the codes dnsaur has
	// no opinion about, handed over as the bytes the operator gave.
	for _, g := range o.Options {
		options = append(options, map[string]any{"code": g.Code, "csv-format": false, "data": g.Hex})
	}
	return options
}

// staticRoutes spells option 121 the way Kea's built-in definition takes it:
// "destination - router" pairs, comma-separated.
func staticRoutes(rs []store.StaticRoute) string {
	out := make([]string, len(rs))
	for i, r := range rs {
		out[i] = r.Destination + " - " + r.Router
	}
	return strings.Join(out, ", ")
}

// Kea's own advice: renew at half the lifetime, rebind at seven eighths.
func renewTimer(lifetime int) int  { return lifetime / 2 }
func rebindTimer(lifetime int) int { return lifetime * 7 / 8 }

func option(name, data string) map[string]any {
	return map[string]any{"name": name, "data": data}
}

func renderReservations(rs []store.Reservation) []any {
	out := make([]any, 0, len(rs))
	for _, r := range rs {
		entry := map[string]any{"hw-address": r.MAC, "ip-address": r.IP}
		if r.Hostname != "" {
			entry["hostname"] = r.Hostname
		}
		out = append(out, entry)
	}
	return out
}

// dnsServers prefers explicit scope addresses over automatic peer selection.
func dnsServers(in RenderInput, s store.Scope) (string, error) {
	if s.DNSServers != "" {
		return s.DNSServers, nil
	}
	servers := make([]string, len(in.DNSServers))
	for i, host := range in.DNSServers {
		if host == "" {
			local, err := localAddrIn(in.LocalAddrs, s)
			if err != nil {
				return "", err
			}
			host = local
		}
		servers[i] = host
	}
	return strings.Join(servers, ", "), nil
}

func localAddrIn(local []netip.Prefix, s store.Scope) (string, error) {
	cidr, err := netip.ParsePrefix(s.CIDR)
	if err != nil {
		return "", fmt.Errorf("scope %s: parsing cidr %q: %w", s.Name, s.CIDR, err)
	}
	for _, p := range local {
		// Unmap first: a v4 address the kernel reported in its 4-in-6
		// spelling is the same address, and neither Is4 nor Contains would
		// say so while it wears ::ffff:.
		if a := p.Addr().Unmap(); a.Is4() && !a.IsLoopback() && cidr.Contains(a) {
			return a.String(), nil
		}
	}
	return "", fmt.Errorf("scope %s: %w %s", s.Name, ErrNoLocalAddress, s.CIDR)
}

// atLeast compares the first three numeric fields of a version string against want.
func atLeast(version string, want [3]int) bool {
	fields := strings.Split(version, ".")
	if len(fields) < len(want) {
		return false
	}
	for i, w := range want {
		n, err := strconv.Atoi(fields[i])
		if err != nil {
			return false
		}
		if n != w {
			return n > w
		}
	}
	return true
}

func anySlice(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}
