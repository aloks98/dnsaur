package zones

import (
	"net/netip"
	"strings"

	"github.com/miekg/dns"
)

// ReverseName returns the reverse DNS owner for addr without a trailing dot.
func ReverseName(addr netip.Addr) string {
	arpa, err := dns.ReverseAddr(addr.Unmap().String())
	if err != nil {
		// addr is a valid netip.Addr, so its String() form always parses;
		// this is unreachable outside the invalid zero Addr.
		return ""
	}
	return strings.TrimSuffix(arpa, ".")
}

// ReverseZoneFor picks the deepest zone in zoneNames that covers addr and returns
// addr's record name relative to that zone.
func ReverseZoneFor(addr netip.Addr, zoneNames []string) (zone string, rel string, ok bool) {
	labels := dns.SplitDomainName(ReverseName(addr))

	have := make(map[string]bool, len(zoneNames))
	for _, zn := range zoneNames {
		have[normalizeName(zn)] = true
	}

	for i := range labels {
		candidate := strings.Join(labels[i:], ".")
		if !have[candidate] {
			continue
		}
		if i == 0 {
			return candidate, apexName, true
		}
		return candidate, strings.Join(labels[:i], "."), true
	}
	return "", "", false
}
