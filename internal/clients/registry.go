package clients

import (
	"cmp"
	"context"
	"log/slog"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
)

// macPrefix opens the third matcher kind.
const macPrefix = "mac:"

type cidrEntry struct {
	prefix netip.Prefix
	info   dnssrv.ClientInfo
}

type snapshot struct {
	exact map[netip.Addr]dnssrv.ClientInfo
	cidrs []cidrEntry // sorted by prefix length, longest first
}

// LeaseLookup is the current address of a MAC, from the DHCP lease table.
type LeaseLookup func(mac string) (netip.Addr, bool)

type Registry struct {
	cs   store.ClientStore
	snap atomic.Pointer[snapshot]
	// Serialize reads and publication so a slow rebuild cannot replace a newer
	// snapshot.
	mu sync.Mutex
	// Cache client rows so lease updates can refresh MAC matchers without querying
	// the store.
	rows   []client
	leases LeaseLookup
}

// client is one stored row reduced to what the snapshot is built from.
type client struct {
	matcher string
	info    dnssrv.ClientInfo
}

// NormalizeMatcher validates and canonicalises IP, CIDR and mac: matchers for
// Lookup.
func NormalizeMatcher(m string) (string, bool) {
	if mac, ok := strings.CutPrefix(m, macPrefix); ok {
		canonical, ok := store.CanonicalMAC(mac)
		if !ok {
			return "", false
		}
		return macPrefix + canonical, true
	}
	if ip, err := netip.ParseAddr(m); err == nil {
		if ip.Zone() != "" {
			return "", false
		}
		return ip.Unmap().String(), true
	}
	p, err := netip.ParsePrefix(m)
	if err != nil {
		return "", false
	}
	addr, bits := p.Addr(), p.Bits()
	if addr.Is4In6() {
		// ::ffff:10.0.0.0/120 is 10.0.0.0/24; anything shorter than the
		// 96-bit mapping prefix is not a v4 range at all.
		if bits < 96 {
			return "", false
		}
		addr, bits = addr.Unmap(), bits-96
	}
	return netip.PrefixFrom(addr, bits).Masked().String(), true
}

func NewRegistry(cs store.ClientStore) *Registry {
	r := &Registry{cs: cs}
	r.snap.Store(&snapshot{exact: map[netip.Addr]dnssrv.ClientInfo{}})
	return r
}

func (r *Registry) Reload(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	groups, err := r.cs.Groups(ctx)
	if err != nil {
		return err
	}
	gname := map[int64]string{}
	for _, g := range groups {
		gname[g.ID] = g.Name
	}
	cls, err := r.cs.Clients(ctx)
	if err != nil {
		return err
	}
	rows := make([]client, 0, len(cls))
	for _, c := range cls {
		rows = append(rows, client{
			matcher: c.Matcher,
			info:    dnssrv.ClientInfo{ID: c.ID, Name: c.Name, GroupID: c.GroupID, GroupName: gname[c.GroupID]},
		})
	}
	r.rows = rows
	r.rebuild()
	return nil
}

// SetLeaseLookup installs the lease table the `mac` matchers resolve through and
// re-resolves them against it now.
func (r *Registry) SetLeaseLookup(fn LeaseLookup) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.leases = fn
	r.rebuild()
}

// rebuild derives the snapshot from the last client list read and the
// current lease table, and swaps it in. Callers hold mu.
func (r *Registry) rebuild() {
	s := &snapshot{exact: map[netip.Addr]dnssrv.ClientInfo{}}
	// Track which matcher claimed an address to report collisions with MAC-derived
	// matches.
	claims := map[netip.Addr]string{}
	claim := func(ip netip.Addr, matcher string, info dnssrv.ClientInfo) {
		if held, taken := claims[ip]; taken {
			slog.Warn("two client matchers resolve to the same address, the later one wins",
				"address", ip, "matcher", held, "also", matcher)
		}
		claims[ip] = matcher
		s.exact[ip] = info
	}
	for _, c := range r.rows {
		// Normalise legacy rows written before API validation was added.
		m, ok := NormalizeMatcher(c.matcher)
		if !ok {
			slog.Warn("client matcher is not an IP, CIDR or MAC, skipping it", "client", c.info.ID, "matcher", c.matcher)
			continue
		}
		if mac, ok := strings.CutPrefix(m, macPrefix); ok {
			// A MAC without a lease has no IP to match.
			if r.leases == nil {
				continue
			}
			ip, ok := r.leases(mac)
			if !ok {
				continue
			}
			claim(ip.Unmap(), m, c.info)
			continue
		}
		if ip, err := netip.ParseAddr(m); err == nil {
			claim(ip, m, c.info)
			continue
		}
		if p, err := netip.ParsePrefix(m); err == nil {
			s.cidrs = append(s.cidrs, cidrEntry{prefix: p, info: c.info})
		}
	}
	slices.SortFunc(s.cidrs, func(a, b cidrEntry) int { return cmp.Compare(b.prefix.Bits(), a.prefix.Bits()) })
	r.snap.Store(s)
}

func (r *Registry) Lookup(ip netip.Addr) dnssrv.ClientInfo {
	ip = ip.Unmap()
	s := r.snap.Load()
	if info, ok := s.exact[ip]; ok {
		return info
	}
	for _, e := range s.cidrs {
		if e.prefix.Contains(ip) {
			return e.info
		}
	}
	return dnssrv.ClientInfo{GroupID: 1, GroupName: "default"}
}

func (r *Registry) Middleware() dnssrv.Middleware {
	return func(next dnssrv.Handler) dnssrv.Handler {
		return dnssrv.HandlerFunc(func(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
			req.Client = r.Lookup(req.ClientIP)
			return next.ServeDNS(ctx, req)
		})
	}
}
