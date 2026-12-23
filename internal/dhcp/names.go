package dhcp

import (
	"context"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// maxNameTTL caps what a lease's name is cached for.
const maxNameTTL = 300 * time.Second

// arpaSuffix is the IPv4 reverse tree. DHCPv4 hands out nothing under
// ip6.arpa, so a query there is never one of these names.
const arpaSuffix = ".in-addr.arpa"

// ZoneCheck reports whether a zone this server holds has an exact record for name.
type ZoneCheck func(name string) bool

// Names answers lease-based A and PTR queries. Explicit zone records take priority.
func Names(m *Manager, scopes func() []store.Scope, zc ZoneCheck) dnssrv.Middleware {
	var view atomic.Pointer[[]store.Scope]
	initial := scopes()
	view.Store(&initial)
	// Collisions are a property of the table, not of a query, so they are reported
	// once when the table changes.
	m.Subscribe(func(t *Table) {
		current := scopes()
		view.Store(&current)
		logCollisions(m.log, t)
	})

	return func(next dnssrv.Handler) dnssrv.Handler {
		return dnssrv.HandlerFunc(func(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
			// Every lease is an IN address; answering a CH or HS question
			// with one would be a wrong answer rather than a missing one,
			// which is the rule the zones stage below holds to as well.
			if len(req.Msg.Question) == 0 || req.Msg.Question[0].Qclass != dns.ClassINET {
				return next.ServeDNS(ctx, req)
			}
			name, table := req.QName(), m.Table()
			var rr dns.RR
			// held is a name this server hands out but has no record of this type
			// for.
			var held bool
			switch req.QType() {
			case dns.TypeA:
				rr = forward(table, req.Msg.Question[0].Name, name)
			case dns.TypePTR:
				rr = reverse(table, req.Msg.Question[0].Name, name, *view.Load())
			default:
				_, held = leaseFor(table, name)
			}
			if (rr == nil && !held) || (zc != nil && zc(name)) {
				return next.ServeDNS(ctx, req)
			}
			reply := new(dns.Msg)
			reply.SetReply(req.Msg)
			reply.Authoritative = true
			if rr != nil {
				reply.Answer = []dns.RR{rr}
			}
			return &dnssrv.Response{Msg: reply, Decision: dnssrv.DecisionAuthoritative, Matched: "dhcp"}, nil
		})
	}
}

// leaseFor is the live lease a name resolves to.
func leaseFor(t *Table, name string) (LeaseEntry, bool) {
	label, suffix, ok := strings.Cut(name, ".")
	if !ok {
		return LeaseEntry{}, false
	}
	e, ok := t.ByName(label, suffix)
	if !ok {
		return LeaseEntry{}, false
	}
	if _, live := ttlFor(e); !live {
		return LeaseEntry{}, false
	}
	return e, true
}

// forward is the A record for a leased name, or nil when no lease answers to
// it. qname is the question as asked (the answer echoes it); name is the
// lowercased form the table is keyed on.
func forward(t *Table, qname, name string) dns.RR {
	e, ok := leaseFor(t, name)
	if !ok || !e.IP.Is4() {
		return nil
	}
	ttl, _ := ttlFor(e)
	return &dns.A{
		Hdr: dns.RR_Header{Name: qname, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: ttl},
		A:   net.IP(e.IP.AsSlice()),
	}
}

// reverse is the PTR record for an address a scope hands out, or nil when
// the address is outside every scope, nothing leases it, or the lease has no
// name to point at.
func reverse(t *Table, qname, name string, scopes []store.Scope) dns.RR {
	addr, ok := addrFromArpa(name)
	if !ok || !inAnyScope(addr, scopes) {
		return nil
	}
	e, ok := t.ByIP(addr)
	if !ok {
		return nil
	}
	target := nameKey(SanitizeLabel(e.Hostname), e.Suffix)
	if target == "" {
		return nil
	}
	ttl, ok := ttlFor(e)
	if !ok {
		return nil
	}
	return &dns.PTR{
		Hdr: dns.RR_Header{Name: qname, Rrtype: dns.TypePTR, Class: dns.ClassINET, Ttl: ttl},
		Ptr: dns.Fqdn(target),
	}
}

// ttlFor caps the TTL at 300 seconds or the remaining lease lifetime and rejects
// expired leases.
func ttlFor(e LeaseEntry) (uint32, bool) {
	if e.ExpiresAt.IsZero() {
		return uint32(maxNameTTL / time.Second), true
	}
	remaining := time.Until(e.ExpiresAt)
	if remaining <= 0 {
		return 0, false
	}
	return uint32(min(remaining, maxNameTTL) / time.Second), true
}

// addrFromArpa reads the address out of an in-addr.arpa name. It is the
// inverse of dns.ReverseAddr, which miekg has no counterpart for.
func addrFromArpa(name string) (netip.Addr, bool) {
	rest, ok := strings.CutSuffix(name, arpaSuffix)
	if !ok {
		return netip.Addr{}, false
	}
	labels := strings.Split(rest, ".")
	if len(labels) != 4 {
		return netip.Addr{}, false
	}
	slices.Reverse(labels)
	// ParseAddr is strict about what each label may be — no leading zeros,
	// nothing out of range — so "010.0.0.1.in-addr.arpa" is not an address
	// this server answers for rather than another spelling of one that is.
	addr, err := netip.ParseAddr(strings.Join(labels, "."))
	if err != nil || !addr.Is4() {
		return netip.Addr{}, false
	}
	return addr, true
}

func inAnyScope(addr netip.Addr, scopes []store.Scope) bool {
	for _, s := range scopes {
		if p, err := netip.ParsePrefix(s.CIDR); err == nil && p.Contains(addr) {
			return true
		}
	}
	return false
}

// logCollisions reports every lease that wanted a name another lease kept.
func logCollisions(log *slog.Logger, t *Table) {
	wanted := map[string][]LeaseEntry{}
	for _, e := range t.All() {
		key := nameKey(SanitizeLabel(e.Hostname), e.Suffix)
		if key == "" {
			continue
		}
		wanted[key] = append(wanted[key], e)
	}
	for key, entries := range wanted {
		if len(entries) < 2 {
			continue
		}
		label, suffix, _ := strings.Cut(key, ".")
		kept, ok := t.ByName(label, suffix)
		if !ok {
			continue
		}
		for _, e := range entries {
			// One device with a lease in two scopes under one suffix is not
			// a collision: it is the same machine either way.
			if e.MAC == kept.MAC {
				continue
			}
			log.Warn("two dhcp leases want the same name, the newer keeps it",
				"name", key, "kept", kept.MAC, "dropped", e.MAC)
		}
	}
}
