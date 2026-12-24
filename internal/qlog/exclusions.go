package qlog

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strings"

	"github.com/aloks98/dnsaur/internal/clients"
	"github.com/miekg/dns"
)

const ExclusionsKey = "qlog.exclusions"

// Exclusions is an immutable snapshot. A nil snapshot logs everything.
type Exclusions struct {
	rules []exclusion
}

type exclusion struct {
	domain       string
	suffix       bool
	clients      []netip.Prefix
	qtype, rcode string
}

// ParseExclusions validates the whole setting, including disabled rules, before
// any of it can replace the active snapshot.
func ParseExclusions(raw string) (*Exclusions, error) {
	// JSON object keys must match the dashboard exactly. Treating a misspelled
	// or null condition as omitted could silently exclude a wider set of queries.
	var rules []map[string]any
	if err := json.Unmarshal([]byte(raw), &rules); err != nil || rules == nil {
		return nil, errors.New("expected an array of query log exclusion rules")
	}
	var out Exclusions
	for i, rule := range rules {
		r, err := compileRule(rule)
		if err != nil {
			return nil, fmt.Errorf("rule %d: %w", i+1, err)
		}
		if rule["disabled"] != true {
			out.rules = append(out.rules, r)
		}
	}
	if len(out.rules) == 0 {
		return nil, nil
	}
	return &out, nil
}

var domainPattern = regexp.MustCompile(`^(\*\.)?[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$`)

func compileRule(rule map[string]any) (exclusion, error) {
	var r exclusion
	var name, list string
	for key, value := range rule {
		if key == "disabled" {
			if _, ok := value.(bool); !ok {
				return r, errors.New("disabled must be true or false")
			}
			continue
		}
		text, ok := value.(string)
		if !ok {
			return r, fmt.Errorf("%s must be a string", key)
		}
		text = strings.TrimSpace(text)
		switch key {
		case "domain":
			name = strings.ToLower(text)
		case "clients":
			list = text
		case "qtype":
			r.qtype = strings.ToUpper(text)
		case "rcode":
			r.rcode = strings.ToUpper(text)
		default:
			return r, fmt.Errorf("unknown condition %q", key)
		}
	}
	if name != "" {
		name = strings.TrimSuffix(name, ".")
		if len(name) > 253 || !domainPattern.MatchString(name) {
			return r, errors.New("use a domain like localhost or *.example.org")
		}
		// Keep the leading dot on a suffix so it only matches subdomains.
		r.domain, r.suffix = strings.CutPrefix(name, "*")
	}
	if list != "" {
		for item := range strings.SplitSeq(list, ",") {
			value, _ := clients.NormalizeMatcher(strings.TrimSpace(item))
			if ip, err := netip.ParseAddr(value); err == nil {
				r.clients = append(r.clients, netip.PrefixFrom(ip, ip.BitLen()))
			} else if prefix, err := netip.ParsePrefix(value); err == nil {
				r.clients = append(r.clients, prefix)
			} else {
				return r, fmt.Errorf("invalid client IP or CIDR %q", item)
			}
		}
	}
	if r.qtype != "" {
		code, ok := dns.StringToType[r.qtype]
		if !ok {
			return r, fmt.Errorf("unknown query type %q", r.qtype)
		}
		r.qtype = dns.TypeToString[code]
	}
	if r.rcode != "" {
		code, ok := dns.StringToRcode[r.rcode]
		if !ok {
			return r, fmt.Errorf("unknown response status %q", r.rcode)
		}
		r.rcode = dns.RcodeToString[code]
	}
	if r.domain == "" && len(r.clients) == 0 && r.qtype == "" && r.rcode == "" {
		return r, errors.New("set at least one condition")
	}
	return r, nil
}

func (x *Exclusions) matches(name string, ip netip.Addr, qtype, rcode string) bool {
	if x == nil {
		return false
	}
	ip = ip.Unmap()
	for i := range x.rules {
		r := &x.rules[i]
		if (r.qtype != "" && r.qtype != qtype) || (r.rcode != "" && r.rcode != rcode) {
			continue
		}
		if r.domain != "" && r.domain != name && (!r.suffix || !strings.HasSuffix(name, r.domain)) {
			continue
		}
		if len(r.clients) == 0 {
			return true
		}
		for _, prefix := range r.clients {
			if prefix.Contains(ip) {
				return true
			}
		}
	}
	return false
}
