package zones

import (
	"net"
	"strconv"
	"strings"
)

// forward_to accepts comma-separated hosts with optional ports. Bracket IPv6
// literals when specifying a port.

// ForwardTarget is one parsed entry.
type ForwardTarget struct {
	// Host is as written and may be a hostname.
	Host string
	Port uint16
}

// Addr is the target in dial form, which is what reaches the forwarder's
// conditional routing table.
func (t ForwardTarget) Addr() string {
	return net.JoinHostPort(t.Host, strconv.Itoa(int(t.Port)))
}

// ValidateForwardTo reports whether s is a well-formed forward_to list. Use it
// at write time. An empty list is valid.
func ValidateForwardTo(s string) error {
	_, err := ParseForwardTo(s)
	return err
}

// ParseForwardTo parses s into the targets a forwarder zone's queries go to.
func ParseForwardTo(s string) ([]ForwardTarget, error) {
	var out []ForwardTarget
	err := splitList(s, func(field string) error {
		host, port, err := parseHostPort("forward target", field, field)
		if err != nil {
			return err
		}
		out = append(out, ForwardTarget{Host: host, Port: port})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// FormatForwardTo writes targets back in the spelling ParseForwardTo reads.
func FormatForwardTo(ts []ForwardTarget) string {
	parts := make([]string, 0, len(ts))
	for _, t := range ts {
		parts = append(parts, t.Addr())
	}
	return strings.Join(parts, ", ")
}
