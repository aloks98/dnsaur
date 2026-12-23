package app

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/miekg/dns"
)

// zoneLookup resolves peer names outside the authoritative zone stage. Cache results
// so repeated NOTIFY packets cannot force a lookup each.
type zoneLookup struct{ a *App }

// zoneLookup returns the App's own Lookup, exported to this package's tests
// so they can drive it without a transfer around it.
func (a *App) zoneLookup() zoneLookup { return zoneLookup{a: a} }

// tail sends peer lookups through the cache and forwarder without recursing into
// zone resolution.
func (l zoneLookup) tail() dnssrv.Handler {
	if l.a.dnsCache == nil {
		return l.a.fwd
	}
	return l.a.dnsCache.Middleware()(l.a.fwd)
}

// LookupNetIP resolves host, honouring network the way *net.Resolver does: "ip" asks
// for both families, "ip4" and "ip6" for one each.
func (l zoneLookup) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	var qtypes []uint16
	switch network {
	case "ip":
		qtypes = []uint16{dns.TypeA, dns.TypeAAAA}
	case "ip4":
		qtypes = []uint16{dns.TypeA}
	case "ip6":
		qtypes = []uint16{dns.TypeAAAA}
	default:
		return nil, net.UnknownNetworkError(network)
	}
	h := l.tail()
	// Concurrently, as the standard resolver does: run serially, a name whose
	// upstreams are silent costs two full forwarder timeouts, and NOTIFY's
	// whole budget is ten seconds.
	found := make([][]netip.Addr, len(qtypes))
	errs := make([]error, len(qtypes))
	var wg sync.WaitGroup
	for i, qtype := range qtypes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			found[i], errs[i] = ask(ctx, h, host, qtype)
		}()
	}
	wg.Wait()
	out := slices.Concat(found...)
	if len(out) == 0 {
		return nil, fmt.Errorf("lookup %s: %w", host, errors.Join(errs...))
	}
	return out, nil
}

// ask sends one question into h and reads the addresses out of the answer.
func ask(ctx context.Context, h dnssrv.Handler, host string, qtype uint16) ([]netip.Addr, error) {
	m := new(dns.Msg)
	m.Id = dns.Id()
	m.RecursionDesired = true
	m.Question = []dns.Question{{Name: dns.Fqdn(host), Qtype: qtype, Qclass: dns.ClassINET}}
	m.SetEdns0(1232, false)

	resp, err := h.ServeDNS(ctx, &dnssrv.Request{Msg: m})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", dns.TypeToString[qtype], err)
	}
	if resp == nil || resp.Msg == nil {
		return nil, fmt.Errorf("%s: no answer", dns.TypeToString[qtype])
	}
	if resp.Msg.Rcode != dns.RcodeSuccess {
		return nil, fmt.Errorf("%s: %s", dns.TypeToString[qtype], dns.RcodeToString[resp.Msg.Rcode])
	}
	var out []netip.Addr
	for _, rr := range resp.Msg.Answer {
		var ip net.IP
		switch v := rr.(type) {
		case *dns.A:
			ip = v.A.To4()
		case *dns.AAAA:
			ip = v.AAAA
		default:
			continue
		}
		if addr, ok := netip.AddrFromSlice(ip); ok {
			out = append(out, addr)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%s: no addresses", dns.TypeToString[qtype])
	}
	return out, nil
}
