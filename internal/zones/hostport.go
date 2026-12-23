package zones

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"github.com/miekg/dns"
)

// splitList calls each with every entry of a comma-separated list column, trimmed,
// skipping the empty ones.
func splitList(s string, each func(field string) error) error {
	for _, field := range strings.Split(s, ",") {
		field = strings.TrimSpace(field)
		if field == "" {
			continue
		}
		if err := each(field); err != nil {
			return err
		}
	}
	return nil
}

// keyNameForbidden are the characters a TSIG key name may not carry in either format
// that names one.
const keyNameForbidden = " \t\r\n/\\,:"

// validDNSName checks whether the host is a usable DNS name.
func validDNSName(name, forbidden string) bool {
	if name == "" || strings.ContainsAny(name, forbidden) {
		return false
	}
	for _, label := range strings.Split(strings.TrimSuffix(name, "."), ".") {
		if label == "" {
			return false
		}
	}
	_, ok := dns.IsDomainName(name)
	return ok
}

// parseHostPort splits one "host", "host:port" or "[v6]:port" entry into a validated
// host and a port, defaulting to DefaultPrimaryPort.
func parseHostPort(label, field, hostPart string) (string, uint16, error) {
	host, portStr, err := net.SplitHostPort(hostPart)
	if err != nil {
		// Accept a missing port and bare IPv6 literals, but report other
		// SplitHostPort failures.
		var addrErr *net.AddrError
		if !errors.As(err, &addrErr) {
			return "", 0, fmt.Errorf("%s %q: %w", label, field, err)
		}
		host, portStr = hostPart, ""
		// Allow bracketed IPv6 even when the port is omitted.
		if inner, ok := strings.CutPrefix(host, "["); ok {
			if inner, ok := strings.CutSuffix(inner, "]"); ok {
				if _, err := netip.ParseAddr(inner); err == nil {
					host = inner
				}
			}
		}
	}
	port := uint16(DefaultPrimaryPort)
	if portStr != "" {
		n, err := strconv.ParseUint(portStr, 10, 16)
		if err != nil || n == 0 {
			return "", 0, fmt.Errorf("%s %q: port must be between 1 and 65535", label, field)
		}
		port = uint16(n)
	}
	if !validPrimaryHost(host) {
		return "", 0, fmt.Errorf("%s %q: host must be an IP address or a domain name", label, field)
	}
	return host, port, nil
}
