package zones

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"strings"
)

// primaries lists transfer sources in preference order.

// DefaultPrimaryPort is the port assumed for an entry that names none —
// 53, the port any other DNS server is reached on.
const DefaultPrimaryPort = 53

// Lookup is how this package turns a hostname in a zone's configuration — a
// secondary's primaries, a NOTIFY target, a stub's out-of-zone nameserver — into
// addresses.
type Lookup interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// primary is one entry of the list in the form it was written: a host that
// may still be a name, and a port that has already had the default applied.
type primary struct {
	host string
	port uint16
}

// ValidatePrimaries reports whether s is a well-formed primaries list, doing no name
// resolution: a hostname is accepted on its spelling alone.
func ValidatePrimaries(s string) error {
	_, err := splitPrimaries(s)
	return err
}

// ParsePrimaries resolves entries in configured order. Resolve again for each
// transfer so hostname changes take effect.
func ParsePrimaries(ctx context.Context, res Lookup, s string) ([]netip.AddrPort, error) {
	ps, err := splitPrimaries(s)
	if err != nil {
		return nil, err
	}
	if res == nil {
		res = net.DefaultResolver
	}
	var (
		out      []netip.AddrPort
		failures []error
	)
	for _, p := range ps {
		aps, err := p.resolve(ctx, res)
		if err != nil {
			failures = append(failures, err)
			continue
		}
		out = append(out, aps...)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no primary resolved: %w", errors.Join(failures...))
	}
	if len(failures) > 0 {
		slog.Debug("some of a zone's primaries did not resolve; using the rest",
			"primaries", s, "err", errors.Join(failures...))
	}
	return out, nil
}

// PrimaryLiterals returns the entries of s that are already IP addresses, resolving
// nothing, and reports whether any entry is a hostname that only a lookup could
// answer for.
func PrimaryLiterals(s string) ([]netip.AddrPort, bool, error) {
	ps, err := splitPrimaries(s)
	if err != nil {
		return nil, false, err
	}
	var (
		out   []netip.AddrPort
		names bool
	)
	for _, p := range ps {
		addr, err := netip.ParseAddr(p.host)
		if err != nil {
			names = true
			continue
		}
		out = append(out, netip.AddrPortFrom(addr.Unmap(), p.port))
	}
	return out, names, nil
}

// FormatPrimaries writes addresses back in the format ParsePrimaries reads, so a
// resolved list can be recorded (which primary answered, say) in the same spelling
// the column uses.
func FormatPrimaries(aps []netip.AddrPort) string {
	parts := make([]string, 0, len(aps))
	for _, ap := range aps {
		parts = append(parts, ap.String())
	}
	return strings.Join(parts, ", ")
}

func (p primary) resolve(ctx context.Context, res Lookup) ([]netip.AddrPort, error) {
	// An IP literal is already the answer; going to the resolver for it
	// would make a transfer to a literal address depend on DNS working.
	if addr, err := netip.ParseAddr(p.host); err == nil {
		return []netip.AddrPort{netip.AddrPortFrom(addr.Unmap(), p.port)}, nil
	}
	addrs, err := res.LookupNetIP(ctx, "ip", p.host)
	if err != nil {
		return nil, fmt.Errorf("resolving primary %q: %w", p.host, err)
	}
	if len(addrs) == 0 {
		// Guard against an empty address list even when the lookup reports success.
		return nil, fmt.Errorf("primary %q resolved to no addresses", p.host)
	}
	out := make([]netip.AddrPort, 0, len(addrs))
	for _, a := range addrs {
		// Unmap so a v4 address prints and dials as 10.0.0.1:53 rather than
		// [::ffff:10.0.0.1]:53.
		out = append(out, netip.AddrPortFrom(a.Unmap(), p.port))
	}
	return out, nil
}

func splitPrimaries(s string) ([]primary, error) {
	var out []primary
	err := splitList(s, func(field string) error {
		host, port, err := parseHostPort("primary", field, field)
		if err != nil {
			return err
		}
		out = append(out, primary{host: host, port: port})
		return nil
	})
	if err != nil {
		return nil, err
	}
	// A list that is *only* separators arrives here with nothing in it, and
	// this is where it fails.
	if len(out) == 0 {
		return nil, errors.New("at least one primary is required")
	}
	return out, nil
}

// validPrimaryHost accepts an IP literal or a domain name.
func validPrimaryHost(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return true
	}
	return validDNSName(host, " \t\r\n/\\:")
}
