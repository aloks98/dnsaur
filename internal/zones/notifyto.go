package zones

import (
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/miekg/dns"
)

// notify_to lists comma-separated hosts with optional ports and TSIG keys, e.g.
// ns2.example.com:5353 key:ns2-xfer.

const notifyKeyPrefix = "key:"

// NotifyTarget is one parsed entry.
type NotifyTarget struct {
	// Host is as written and may be a hostname; it is resolved at send time.
	Host string
	Port uint16
	// Key is the canonical TSIG name (lowercase, trailing dot) this target's
	// NOTIFY is signed under, or "" to send unsigned.
	Key string
}

// Addr is the target's host and port in dial form, and is the identity zone_notifies
// keys a row on.
func (t NotifyTarget) Addr() string {
	return net.JoinHostPort(t.Host, strconv.Itoa(int(t.Port)))
}

// ValidateNotifyTo reports whether s is a well-formed notify_to list. Use it
// at write time. An empty list is valid and means notify nobody.
func ValidateNotifyTo(s string) error {
	_, err := ParseNotifyTo(s)
	return err
}

// ParseNotifyTo parses s into the targets a NOTIFY is sent to.
func ParseNotifyTo(s string) ([]NotifyTarget, error) {
	// Unlike splitPrimaries there is no "at least one" check at the end.
	var out []NotifyTarget
	err := splitList(s, func(field string) error {
		t, err := parseNotifyTarget(field)
		if err != nil {
			return err
		}
		out = append(out, t)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func parseNotifyTarget(field string) (NotifyTarget, error) {
	// The key is a suffix on the entry, so it comes off before the host is
	// looked at — otherwise SplitHostPort would see the whole string.
	hostPart := field
	key := ""
	if i := strings.IndexAny(field, " \t"); i >= 0 {
		hostPart = strings.TrimSpace(field[:i])
		rest := strings.TrimSpace(field[i:])
		// Exactly one trailing token, and it must be the key.
		if !strings.HasPrefix(strings.ToLower(rest), notifyKeyPrefix) {
			return NotifyTarget{}, fmt.Errorf("notify target %q: expected `key:<name>` after the host", field)
		}
		name := strings.TrimSpace(rest[len(notifyKeyPrefix):])
		if strings.ContainsAny(name, " \t") {
			return NotifyTarget{}, fmt.Errorf("notify target %q: only one `key:<name>` is allowed, and it must be the last token", field)
		}
		if !validDNSName(name, keyNameForbidden) {
			return NotifyTarget{}, fmt.Errorf("notify target %q: key name must be a domain name", field)
		}
		key = dns.CanonicalName(name)
	}

	// A field that is only a key names no target.
	if strings.HasPrefix(strings.ToLower(hostPart), notifyKeyPrefix) {
		return NotifyTarget{}, fmt.Errorf("notify target %q: needs a host before the key", field)
	}

	host, port, err := parseHostPort("notify target", field, hostPart)
	if err != nil {
		return NotifyTarget{}, err
	}
	return NotifyTarget{Host: host, Port: port, Key: key}, nil
}

// FormatNotifyTo writes targets back in the spelling ParseNotifyTo reads.
func FormatNotifyTo(ts []NotifyTarget) string {
	parts := make([]string, 0, len(ts))
	for _, t := range ts {
		s := t.Addr()
		if t.Key != "" {
			s += " " + notifyKeyPrefix + t.Key
		}
		parts = append(parts, s)
	}
	return strings.Join(parts, ", ")
}

// NotifyToKeys returns the canonical TSIG key names s names, in order.
func NotifyToKeys(s string) []string {
	ts, err := ParseNotifyTo(s)
	if err != nil {
		return nil
	}
	var out []string
	for _, t := range ts {
		if t.Key != "" {
			out = append(out, t.Key)
		}
	}
	return out
}
