package zones

import (
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// maxCNAMEChase bounds how far an in-zone CNAME chain is followed.
const maxCNAMEChase = 8

// Answer writes an authoritative reply for qname and qtype. Forwarder and stub zones
// leave m untouched and return handled=false for conditional routing.
func (z *Zone) Answer(m *dns.Msg, qname string, qtype uint16, nowMs int64) (handled bool) {
	switch strings.ToLower(z.Type) {
	case "forwarder", "stub":
		return false
	}
	if !z.Serving(nowMs) {
		// Fail locally without AA or SOA because an unavailable secondary cannot
		// deny existence.
		m.Rcode = dns.RcodeServerFailure
		return true
	}
	m.Authoritative = true
	m.Rcode = dns.RcodeSuccess
	z.resolve(m, dns.Fqdn(qname), RelName(qname, z.Name), qtype, 0)
	return true
}

// Serving checks freshness at nowMs (Unix ms). Secondaries without a valid transfer
// still own their suffix and must fail locally.
func (z *Zone) Serving(nowMs int64) bool {
	// Only secondaries expire. Stubs retain their last usable delegation.
	if !strings.EqualFold(z.Type, "secondary") {
		return true
	}
	if z.RefreshedAt == 0 {
		return false
	}
	return z.ExpiresAt == 0 || nowMs < z.ExpiresAt
}

func (z *Zone) resolve(m *dns.Msg, fqdn, rel string, qtype uint16, depth int) {
	// RFC 1034 §4.3.2 step 3(b): a name at or below a zone cut is the child's to
	// serve.
	if z.referral(m, rel) {
		return
	}

	// The managed SOA lives on the zone row so its serial can advance with each
	// edit.
	if rel == apexName && qtype == dns.TypeSOA {
		m.Answer = append(m.Answer, z.SOA())
		return
	}

	if exact := z.rrs(rel); len(exact) > 0 {
		if z.fill(m, fqdn, exact, qtype, depth) {
			return
		}
		// The name exists with other types.
		z.deny(m, dns.RcodeSuccess)
		return
	}

	// A name with descendants exists as an empty non-terminal even with no records
	// of its own, and so does the apex (its SOA is there).
	if rel == apexName || z.hasDescendant(rel) {
		z.deny(m, dns.RcodeSuccess)
		return
	}

	src := z.sourceOfSynthesis(rel)
	if w := z.rrs(src); len(w) > 0 {
		if z.fill(m, fqdn, w, qtype, depth) {
			return
		}
		z.deny(m, dns.RcodeSuccess)
		return
	}

	// RFC 4592 §2.2.3: a wildcard owning no records but with something below it is
	// an empty non-terminal like any other, so the source of synthesis exists.
	if z.hasDescendant(src) {
		z.deny(m, dns.RcodeSuccess)
		return
	}

	z.deny(m, dns.RcodeNameError)
}

func (z *Zone) fill(m *dns.Msg, fqdn string, recs []store.ZoneRecord, qtype uint16, depth int) bool {
	// RFC 1034 §3.6.2: a CNAME is the only data a name may hold, so any query for a
	// different type is answered by following it.
	if qtype != dns.TypeCNAME {
		for _, r := range recs {
			if rrType(r) == dns.TypeCNAME {
				return z.chase(m, fqdn, r, qtype, depth)
			}
		}
	}
	n := 0
	for _, r := range recs {
		if rrType(r) != qtype {
			continue
		}
		rr, err := ToRR(fqdn, r)
		if err != nil {
			continue
		}
		m.Answer = append(m.Answer, rr)
		n++
	}
	// The qtype test is a shortcut, not a gate: attachNSGlue only reacts to NS
	// records in ANSWER, and no other qtype puts one there.
	if n > 0 && qtype == dns.TypeNS {
		z.attachNSGlue(m)
	}
	return n > 0
}

// attachNSGlue adds available address records for nameservers in the response.
func (z *Zone) attachNSGlue(m *dns.Msg) {
	seen := make(map[string]bool, len(m.Answer))
	for _, rr := range m.Answer {
		ns, ok := rr.(*dns.NS)
		if !ok {
			continue
		}
		// Deduplicate NS hosts case-insensitively before adding address records.
		key := dns.CanonicalName(ns.Ns)
		if seen[key] {
			continue
		}
		seen[key] = true
		m.Extra = append(m.Extra, z.glue(ns.Ns)...)
	}
}

func (z *Zone) chase(m *dns.Msg, fqdn string, rec store.ZoneRecord, qtype uint16, depth int) bool {
	rr, err := ToRR(fqdn, rec)
	if err != nil {
		return false
	}
	cn, ok := rr.(*dns.CNAME)
	if !ok {
		return false
	}
	m.Answer = append(m.Answer, cn)
	if depth+1 >= maxCNAMEChase || !z.owns(cn.Target) {
		return true
	}
	// The rcode describes the end of the chain: an in-zone target that does
	// not exist is NXDOMAIN, with the CNAME kept in ANSWER.
	z.resolve(m, dns.Fqdn(cn.Target), RelName(cn.Target, z.Name), qtype, depth+1)
	return true
}

// deny writes a negative answer: rcode, and the zone's SOA in AUTHORITY so a
// resolver can cache the absence instead of re-asking on every lookup (RFC 2308 §3).
func (z *Zone) deny(m *dns.Msg, rcode int) {
	m.Rcode = rcode
	soa := z.SOA()
	// RFC 2308 §5: the negative TTL is min(MINIMUM, the SOA record's own TTL).
	soa.Hdr.Ttl = min(z.SOAMinimum, z.SOATTL)
	m.Ns = append(m.Ns, soa)
}

// referral finds and writes the nearest zone cut between rel and the apex,
// excluding the apex.
func (z *Zone) referral(m *dns.Msg, rel string) bool {
	if rel == apexName {
		return false
	}
	labels := dns.SplitDomainName(normalizeName(rel))
	for i := range labels {
		cut := strings.Join(labels[i:], ".")
		owner := dns.Fqdn(cut + "." + z.Name)
		var auth, glue []dns.RR
		for _, r := range z.rrs(cut) {
			if rrType(r) != dns.TypeNS {
				continue
			}
			rr, err := ToRR(owner, r)
			if err != nil {
				continue
			}
			ns, ok := rr.(*dns.NS)
			if !ok {
				continue
			}
			auth = append(auth, ns)
			glue = append(glue, z.glue(ns.Ns)...)
		}
		if len(auth) == 0 {
			continue
		}
		// We are not authoritative below a cut, and saying otherwise would
		// make a stale copy of the child's data look official.
		m.Authoritative = false
		m.Ns = append(m.Ns, auth...)
		m.Extra = append(m.Extra, glue...)
		return true
	}
	return false
}

// glue returns this zone's addresses for a delegated nameserver.
func (z *Zone) glue(target string) []dns.RR {
	if !z.owns(target) {
		return nil
	}
	fqdn := dns.Fqdn(target)
	var out []dns.RR
	for _, r := range z.rrs(RelName(target, z.Name)) {
		switch rrType(r) {
		case dns.TypeA, dns.TypeAAAA:
			if rr, err := ToRR(fqdn, r); err == nil {
				out = append(out, rr)
			}
		}
	}
	return out
}

// Only the wildcard directly below the closest encloser can match (RFC 4592
// §3.3.1).
func (z *Zone) sourceOfSynthesis(rel string) string {
	if ce := z.closestEncloser(rel); ce != apexName {
		return "*." + ce
	}
	return "*"
}

// closestEncloser finds the deepest existing ancestor, including empty
// non-terminals. The apex always exists.
func (z *Zone) closestEncloser(rel string) string {
	labels := dns.SplitDomainName(normalizeName(rel))
	for i := 1; i < len(labels); i++ {
		anc := strings.Join(labels[i:], ".")
		if len(z.rrs(anc)) > 0 || z.hasDescendant(anc) {
			return anc
		}
	}
	return apexName
}

// hasDescendant reports whether any name in the zone sits below rel, which is what
// makes rel exist as an empty non-terminal.
func (z *Zone) hasDescendant(rel string) bool {
	suffix := "." + normalizeName(rel)
	for name := range z.Records {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}

// rrs returns the records stored at rel, a name relative to the apex.
func (z *Zone) rrs(rel string) []store.ZoneRecord {
	return z.Records[normalizeName(rel)]
}

// owns reports whether name is inside this zone.
func (z *Zone) owns(name string) bool {
	return dns.IsSubDomain(dns.Fqdn(normalizeName(z.Name)), dns.Fqdn(normalizeName(name)))
}

// rrType is a record's stored type as a wire type, or 0 for a type
// miekg/dns does not know — which matches no query.
func rrType(r store.ZoneRecord) uint16 {
	return dns.StringToType[strings.ToUpper(r.Type)]
}
