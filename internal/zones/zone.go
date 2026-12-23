// Package zones provides zone lookup, relative names and RR construction.
// The answering layer handles negative responses, wildcards and referrals.
package zones

import (
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Zone pairs a stored zone with its records, keyed by name relative to the
// zone apex ("@" for the apex itself, "bifrost" for bifrost.<apex>, etc.).
type Zone struct {
	store.Zone
	Records map[string][]store.ZoneRecord
}

// apexName is the relative name of the zone apex, as stored in
// zone_records.name and used as the key for the apex's own records.
const apexName = "@"

// NewZone builds the served form of a stored zone: its records keyed by name
// relative to the apex, with disabled ones dropped.
func NewZone(z store.Zone, recs []store.ZoneRecord) Zone {
	out := Zone{Zone: z, Records: make(map[string][]store.ZoneRecord, len(recs))}
	for _, r := range recs {
		if !r.Enabled {
			continue
		}
		key := normalizeName(r.Name)
		if _, err := ToRR(RecordFQDN(z.Name, r.Name), r); err != nil {
			slog.Warn("zone record cannot be served and is being skipped",
				"zone", z.Name, "record", r.ID, "name", r.Name, "type", r.Type, "err", err)
		}
		out.Records[key] = append(out.Records[key], r)
	}
	return out
}

// SOA builds this zone's SOA record from its stored fields.
func (z *Zone) SOA() *dns.SOA {
	return &dns.SOA{
		Hdr: dns.RR_Header{
			Name:   dns.Fqdn(z.Name),
			Rrtype: dns.TypeSOA,
			Class:  dns.ClassINET,
			Ttl:    z.SOATTL,
		},
		Ns:      dns.Fqdn(z.SOANS),
		Mbox:    dns.Fqdn(z.SOAMbox),
		Serial:  z.SOASerial,
		Refresh: z.SOARefresh,
		Retry:   z.SOARetry,
		Expire:  z.SOAExpire,
		Minttl:  z.SOAMinimum,
	}
}

// normalizeName lowercases s and strips a trailing dot, so callers can pass
// either presentation form interchangeably.
func normalizeName(s string) string {
	return strings.ToLower(strings.TrimSuffix(s, "."))
}

// RelName returns qname's name relative to apex: "@" if qname is the apex itself,
// otherwise the labels left of the apex suffix, dot-joined.
func RelName(qname, apex string) string {
	qname = normalizeName(qname)
	apex = normalizeName(apex)
	if qname == apex {
		return "@"
	}
	if !dns.IsSubDomain(dns.Fqdn(apex), dns.Fqdn(qname)) {
		return qname
	}
	labels := dns.SplitDomainName(qname)
	if n := len(labels) - dns.CountLabel(dns.Fqdn(apex)); n > 0 {
		return strings.Join(labels[:n], ".")
	}
	return qname
}

var errParsesToNothing = errors.New("the record parses to nothing: a ';' makes the rest of the line a comment")

// ToRR rebuilds an RR by handing miekg/dns a master-file line.
func ToRR(fqdn string, rec store.ZoneRecord) (dns.RR, error) {
	rr, err := dns.NewRR(fmt.Sprintf("%s %d IN %s %s", dns.Fqdn(fqdn), rec.TTL, rec.Type, rec.RData))
	if err != nil {
		return nil, err
	}
	if rr == nil {
		return nil, errParsesToNothing
	}
	return rr, nil
}

// RDataOf returns rr's rdata in presentation format: the record as miekg/dns prints
// it, with its own header removed.
func RDataOf(rr dns.RR) string {
	return strings.TrimPrefix(rr.String(), rr.Header().String())
}

// Index is a snapshot of the zones this server is authoritative for, built
// fresh on every store reload.
type Index struct {
	zones  []Zone
	byApex map[string]int // normalized apex name -> index into zones
}

// NewIndex builds an Index over zs. Zone names are expected to be unique;
// if two entries share a name, the later one wins lookups.
func NewIndex(zs []Zone) *Index {
	idx := &Index{zones: zs, byApex: make(map[string]int, len(zs))}
	for i, z := range zs {
		idx.byApex[normalizeName(z.Name)] = i
	}
	return idx
}

// Apex returns a pointer into the Index's own zone slice, or nil — the served zone
// itself and not a copy, so it is to be read and never written (see
// Resolver.Snapshot for what writing through it costs).
func (idx *Index) Apex(name string) *Zone {
	i, ok := idx.byApex[normalizeName(name)]
	if !ok {
		return nil
	}
	return &idx.zones[i]
}

// Find returns the most specific enabled zone claiming qname, or nil.
func (idx *Index) Find(qname string) *Zone {
	labels := dns.SplitDomainName(normalizeName(qname))
	for i := range labels {
		zi, ok := idx.byApex[strings.Join(labels[i:], ".")]
		if !ok {
			continue
		}
		if z := &idx.zones[zi]; z.Enabled {
			return z
		}
	}
	return nil
}

// Zones returns the snapshot's zones, including disabled entries.
func (idx *Index) Zones() []Zone { return idx.zones }
