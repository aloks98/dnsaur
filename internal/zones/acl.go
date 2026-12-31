package zones

import (
	"fmt"
	"net/netip"
	"strings"

	"github.com/miekg/dns"
)

// The `allow_transfer` format: who may pull a zone off this server.

const aclKeyPrefix = "key:"

// ACLEntry holds either an address prefix or a TSIG key name. The unused field
// stays zero.
type ACLEntry struct {
	Prefix netip.Prefix
	Key    string
}

// ValidateACL reports whether s is a well-formed allow_transfer list. Use it
// at write time. An empty list is valid and means deny.
func ValidateACL(s string) error {
	_, err := ParseACL(s)
	return err
}

// ParseACL parses s into the entries a request is matched against.
func ParseACL(s string) ([]ACLEntry, error) {
	var out []ACLEntry
	err := splitList(s, func(field string) error {
		e, err := parseACLEntry(field)
		if err != nil {
			return err
		}
		out = append(out, e)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func parseACLEntry(field string) (ACLEntry, error) {
	if len(field) >= len(aclKeyPrefix) && strings.EqualFold(field[:len(aclKeyPrefix)], aclKeyPrefix) {
		name := strings.TrimSpace(field[len(aclKeyPrefix):])
		if !validDNSName(name, keyNameForbidden) {
			return ACLEntry{}, fmt.Errorf("allow_transfer %q: key name must be a domain name", field)
		}
		// Match the canonical names used by both the TSIG store and signature
		// verification.
		return ACLEntry{Key: dns.CanonicalName(name)}, nil
	}
	if p, err := netip.ParsePrefix(field); err == nil {
		// A bare v4-mapped address is unambiguous — ::ffff:10.0.0.5 names one host,
		// and unmapping it (below) is that host's canonical spelling.
		if p.Addr().Is4In6() {
			return ACLEntry{}, fmt.Errorf("allow_transfer %q: write this as an IPv4 prefix (e.g. 10.0.0.0/24), not an IPv4-mapped IPv6 one", field)
		}
		// Strip host bits so the stored prefix shows the range it actually matches.
		return ACLEntry{Prefix: p.Masked()}, nil
	}
	if addr, err := netip.ParseAddr(field); err == nil {
		addr = addr.Unmap()
		return ACLEntry{Prefix: netip.PrefixFrom(addr, addr.BitLen())}, nil
	}
	return ACLEntry{}, fmt.Errorf("allow_transfer %q: expected an IP address, a CIDR prefix, or key:<name>", field)
}

// FormatACL writes entries back in the spelling ParseACL reads.
func FormatACL(es []ACLEntry) string {
	parts := make([]string, 0, len(es))
	for _, e := range es {
		switch {
		case e.Key != "":
			parts = append(parts, aclKeyPrefix+e.Key)
		case e.Prefix.Bits() == e.Prefix.Addr().BitLen():
			// A single address prints without its all-ones mask: 192.168.1.5, not
			// 192.168.1.5/32.
			parts = append(parts, e.Prefix.Addr().String())
		default:
			parts = append(parts, e.Prefix.String())
		}
	}
	return strings.Join(parts, ", ")
}

// ACLKeys returns the canonical TSIG key names s names, in order.
func ACLKeys(s string) []string {
	es, err := ParseACL(s)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range es {
		if e.Key != "" {
			out = append(out, e.Key)
		}
	}
	return out
}

// ACLAllows checks the unmapped peer address and verified key against the ACL. Use
// an empty key for unsigned or unverified requests.
func ACLAllows(es []ACLEntry, addr netip.Addr, tsigKey string) bool {
	addr = addr.Unmap()
	key := dns.CanonicalName(tsigKey)
	for _, e := range es {
		if e.Key != "" {
			if tsigKey != "" && e.Key == key {
				return true
			}
			continue
		}
		if e.Prefix.Contains(addr) {
			return true
		}
	}
	return false
}
