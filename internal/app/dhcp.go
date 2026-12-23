package app

import (
	"context"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/confsync"
	"github.com/aloks98/dnsaur/internal/dhcp"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
)

const (
	dhcpDomainSetting     = "dhcp.domain"
	dhcpLeaseSetting      = "dhcp.lease_seconds"
	dhcpHAPortSetting     = "dhcp.ha_port"
	dhcpInterfacesSetting = "serve.dhcp_interfaces"
	// dhcpHAPrimarySetting and dhcpHAStandbySetting are the pair the main chose,
	// written here and read on both boxes.
	dhcpHAPrimarySetting = "dhcp.ha_primary"
	dhcpHAStandbySetting = "dhcp.ha_standby"

	defaultLeaseSeconds = 3600
	defaultHAPort       = 8000
)

// dhcpLookupTimeout bounds the DNS stage’s scope refresh.
const dhcpLookupTimeout = 2 * time.Second

// RenderInput is App's half of dhcp.Inputs: everything the engine's configuration is
// made of, gathered from the store, the settings and this box's own place in the
// pair.
func (a *App) RenderInput(ctx context.Context) (dhcp.RenderInput, error) {
	scopes, err := a.st.DHCP().Scopes(ctx)
	if err != nil {
		return dhcp.RenderInput{}, err
	}
	reservations, err := a.st.DHCP().Reservations(ctx)
	if err != nil {
		return dhcp.RenderInput{}, err
	}
	classes, err := a.st.DHCP().Classes(ctx)
	if err != nil {
		return dhcp.RenderInput{}, err
	}
	in := dhcp.RenderInput{
		Scopes:       scopes,
		Classes:      classes,
		Reservations: reservations,
		Domain:       a.getSetting(ctx, dhcpDomainSetting),
		LeaseSeconds: int(a.getInt(ctx, dhcpLeaseSetting, defaultLeaseSeconds)),
		Interfaces:   commaList(a.getSetting(ctx, dhcpInterfacesSetting)),
		Socket:       a.cfg.KeaSocket,
		OwnListen:    firstListen(a.cfg.DNSListen),
		ThisServer:   a.getSetting(ctx, instanceIDSetting),
		LocalAddrs:   localV4Prefixes(),
	}
	peers, dnsServers, err := a.dhcpPair(ctx, in.ThisServer)
	if err != nil {
		return dhcp.RenderInput{}, err
	}
	in.Peers, in.DNSServers = peers, dnsServers
	return in, nil
}

// instanceIDSetting is this box's identity, and the name every peer in the
// HA pair is rendered under.
const instanceIDSetting = "instance.id"

// dhcpPair returns the Kea peers and DNS servers in main-first order on both nodes.
func (a *App) dhcpPair(ctx context.Context, thisServer string) ([]dhcp.Peer, []string, error) {
	own := a.ownDNSHost()
	port := strconv.FormatInt(a.getInt(ctx, dhcpHAPortSetting, defaultHAPort), 10)
	if peer := a.replica.PeerURL(); peer != "" {
		peers, dnsServers := a.replicaPair(ctx, thisServer, own, port, peer)
		return peers, dnsServers, nil
	}
	return a.mainPair(ctx, thisServer, own, port)
}

// mainPair picks the eligible, non-stale replica with the lowest instance ID.
// Publish the pair only after Kea accepts it.
func (a *App) mainPair(ctx context.Context, thisServer, own, port string) ([]dhcp.Peer, []string, error) {
	reps, err := a.replicas.List(ctx)
	if err != nil {
		return nil, nil, err
	}
	standby, standbyHost := "", ""
	for _, r := range reps {
		if r.Stale {
			continue
		}
		// Once per replica per reason, not once per poll: this is read every
		// dhcp.lease_poll_seconds.
		slot := standbyWarnKey + "/" + r.InstanceID
		if !r.DHCP {
			// Skip replicas without a running engine to avoid waiting for a
			// nonexistent standby.
			if prev, warned := a.badSettings.Swap(slot, "engine"); !warned || prev != "engine" {
				slog.Warn("a registered replica runs no dhcp engine, so it cannot be the standby; set kea_socket on it",
					"instance_id", r.InstanceID)
			}
			continue
		}
		host, ok := hostOf(r.DNSAddr)
		if !ok {
			// dns_addr is validated as host:port when it is recorded, so this is a
			// row from a box that registered a hostname.
			if prev, warned := a.badSettings.Swap(slot, r.DNSAddr); !warned || prev != r.DNSAddr {
				slog.Warn("a registered replica's dns_addr is not an address, so it cannot be the dhcp standby",
					"instance_id", r.InstanceID, "dns_addr", r.DNSAddr)
			}
			continue
		}
		a.badSettings.Delete(slot)
		if standby == "" || r.InstanceID < standby {
			standby, standbyHost = r.InstanceID, host
		}
	}
	if standby == "" {
		return nil, []string{own}, nil
	}
	return haPeers(thisServer, own, standby, standbyHost, port), []string{own, standbyHost}, nil
}

// replicaPair is the other end of that choice, read rather than made: a replica
// renders the pair only when the main named it, and every other replica renders no
// HA section and serves DHCP with no partner.
func (a *App) replicaPair(ctx context.Context, thisServer, own, port, peer string) ([]dhcp.Peer, []string) {
	if thisServer == "" || thisServer != a.getSetting(ctx, dhcpHAStandbySetting) {
		return nil, []string{own}
	}
	if strings.Contains(a.getSetting(ctx, confsync.LastErrorSetting), confsync.TokenRefused) {
		return nil, []string{own}
	}
	primary := a.getSetting(ctx, dhcpHAPrimarySetting)
	mainHost := a.mainDNSHost(ctx, peer)
	if primary == "" || mainHost == "" {
		// The main named a standby without naming itself, or this box cannot say
		// where the main answers DNS.
		return nil, []string{own}
	}
	return haPeers(primary, mainHost, thisServer, own, port), []string{mainHost, own}
}

// haPeers is the pair as the hook takes it, in one place because both boxes
// render the identical list — the same names, the same URLs, the same order
// — and only this-server-name differs.
func haPeers(primary, primaryHost, standby, standbyHost, port string) []dhcp.Peer {
	return []dhcp.Peer{
		{Name: primary, URL: "http://" + net.JoinHostPort(primaryHost, port) + "/", Role: "primary"},
		{Name: standby, URL: "http://" + net.JoinHostPort(standbyHost, port) + "/", Role: "standby"},
	}
}

// Rendered is dhcp.Inputs' other half: what became of one render.
func (a *App) Rendered(ctx context.Context, in dhcp.RenderInput, err error) {
	a.recordHAPair(ctx, in, err)
}

// recordHAPair publishes the pair the engine has just accepted, and clears it when
// there is none to publish.
func (a *App) recordHAPair(ctx context.Context, in dhcp.RenderInput, err error) {
	if a.replica.PeerURL() != "" || (err != nil && dhcp.Unanswered(err)) {
		return
	}
	primary, standby := "", ""
	if err == nil && len(in.Peers) == 2 {
		primary, standby = in.Peers[0].Name, in.Peers[1].Name
	}
	if a.getSetting(ctx, dhcpHAPrimarySetting) == primary && a.getSetting(ctx, dhcpHAStandbySetting) == standby {
		return
	}
	// Set, not SetInternal: the choice is configuration both boxes render from, so
	// it has to reach the replica in a bundle.
	if err := a.st.Settings().SetMany(ctx, map[string]string{
		dhcpHAPrimarySetting: primary,
		dhcpHAStandbySetting: standby,
	}); err != nil {
		// Losing the note does not change what the engine is running, and
		// the next accepted render writes it again.
		slog.Warn("recording the dhcp ha pair failed", "err", err)
	}
}

// firstListen is this box's first dns_listen entry as written, for the one
// message that has to quote it back (ErrNoPeerHost).
func firstListen(listen []string) string {
	if len(listen) == 0 {
		return ""
	}
	return listen[0]
}

// ownDNSHost is the host part of this box's first dns_listen entry, and "" when that
// names no host — a wildcard listener, which is the default.
func (a *App) ownDNSHost() string {
	if len(a.cfg.DNSListen) == 0 {
		return ""
	}
	host, ok := hostOf(a.cfg.DNSListen[0])
	if !ok {
		return ""
	}
	return host
}

// mainDNSHost is where the main answers DNS, as a replica knows it: the
// sync.primary_dns override, or the peer URL's host.
func (a *App) mainDNSHost(ctx context.Context, peer string) string {
	if override := a.getSetting(ctx, "sync.primary_dns"); override != "" {
		if host, ok := hostOf(override); ok {
			return host
		}
	}
	u, err := url.Parse(peer)
	if err != nil {
		return ""
	}
	host := u.Hostname()
	if _, err := netip.ParseAddr(host); err != nil {
		// Once per distinct value, not once per poll: this is read every
		// dhcp.lease_poll_seconds, and a line every ten seconds for as long
		// as it takes someone to read one is how a log stops being read.
		if prev, warned := a.badSettings.Swap(syncPeerURLSetting, host); !warned || prev != host {
			slog.Warn("the main is reached by name, so this box renders no dhcp pair; set sync.primary_dns",
				"peer", peer)
		}
		return ""
	}
	return host
}

// standbyWarnKey is not a setting: it prefixes the badSettings slot, one
// per replica, that "this replica cannot be the standby" is throttled on,
// and it shares that map because the map is exactly "the last thing each of
// these was warned about". A line every ten seconds is how a log stops
// being read.
const standbyWarnKey = "dhcp.standby"

// syncPeerURLSetting is the key mainDNSHost warns about. internal/api has
// the same constant for the same row; neither package can name the other's.
const syncPeerURLSetting = "sync.peer_url"

func hostOf(addr string) (string, bool) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil || host == "" {
		return "", false
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.IsUnspecified() {
		return "", false
	}
	return host, true
}

// commaList splits a comma-separated setting the way every other one in this
// codebase is split: entries trimmed, blanks dropped, because " eth0" is not
// an interface name and a trailing comma is not an entry.
func commaList(v string) []string {
	out := []string{}
	for _, part := range strings.Split(v, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// localV4Prefixes provides candidate DNS addresses for wildcard listeners.
func localV4Prefixes() []netip.Prefix {
	ifaces, err := net.Interfaces()
	if err != nil {
		slog.Warn("reading this host's interfaces for the dhcp render failed", "err", err)
		return nil
	}
	var out []netip.Prefix
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			n, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			p, err := netip.ParsePrefix(n.String())
			if err != nil || !p.Addr().Unmap().Is4() {
				continue
			}
			out = append(out, p)
		}
	}
	return out
}

// reconcileDHCP reconfigures Kea when the effective DHCP settings change.
func (a *App) reconcileDHCP(ctx context.Context) {
	if a.dhcp == nil {
		return
	}
	in, err := a.RenderInput(ctx)
	if err != nil {
		// Not rendered from a half-read configuration: the next reconcile,
		// or the next poll's own render, tries again against a store that is
		// answering.
		slog.Warn("reading the dhcp configuration to see whether it changed failed", "err", err)
		return
	}
	// The manager locks comparison and rendering together because a sync
	// import can trigger the settings watcher concurrently.
	if err := a.dhcp.ApplyIfChanged(ctx, in); err != nil {
		// The refusal itself is on the dashboard, put there by the manager.
		slog.Warn("applying the changed dhcp configuration failed", "err", err)
	}
}

// dhcpScopes supplies the subnets eligible for reverse DHCP lookups.
func (a *App) dhcpScopes() []store.Scope {
	ctx, cancel := context.WithTimeout(context.Background(), dhcpLookupTimeout)
	defer cancel()
	scopes, err := a.st.DHCP().Scopes(ctx)
	if err != nil {
		slog.Warn("reading the dhcp scopes for the names stage failed", "err", err)
		return nil
	}
	return scopes
}

// zoneHas is dhcp.ZoneCheck: a record an operator typed beats a name inferred from a
// lease.
func (a *App) zoneHas(name string) bool {
	z := a.resolver.Snapshot().Find(name)
	if z == nil {
		return false
	}
	return len(z.Records[zones.RelName(name, z.Name)]) > 0
}

// leaseHostname is api.Deps.LeaseHostname: the lease table's name for an
// address, joined onto query-log rows as they are read.
func (a *App) leaseHostname(ip netip.Addr) (string, bool) {
	e, ok := a.dhcp.Table().ByIP(ip)
	if !ok || e.Hostname == "" {
		return "", false
	}
	return e.Hostname, true
}

// leaseAddrOf is what the client registry resolves a `mac` matcher through.
func leaseAddrOf(t *dhcp.Table) func(string) (netip.Addr, bool) {
	return func(mac string) (netip.Addr, bool) {
		e, ok := t.ByMAC(mac)
		return e.IP, ok
	}
}
