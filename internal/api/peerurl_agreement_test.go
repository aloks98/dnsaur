package api_test

import (
	"testing"

	"github.com/aloks98/dnsaur/internal/api"
	"github.com/aloks98/dnsaur/internal/confsync"
)

// The peer URL has two graders and one grammar.
func TestPeerURLGrammarsAgree(t *testing.T) {
	for _, tc := range []struct {
		in string
		ok bool
	}{
		{"", true}, // empty is a main, on both sides
		{"https://main.lan", true},
		{"http://main.lan", true},
		{"https://main.lan:8443", true},
		{"https://10.0.0.5:8443", true},
		{"https://[2001:db8::1]:8443", true},
		{"https://main.lan/", true},
		{"main.lan", false},
		{"//main.lan", false},
		{"ftp://main.lan", false},
		{"https://", false},
		{"https://main.lan/dnsaur", false},
		{"https://main.lan?x=1", false},
		{"https://main.lan#frag", false},
		{"https://admin:pw@main.lan", false},
	} {
		settings := api.PeerURLValidator(tc.in) == nil
		// ParsePeerURL has no "empty is fine" case: it is handed a URL the
		// operator typed into the Follow form, where blank is not a value.
		follow := tc.in == ""
		if !follow {
			_, err := confsync.ParsePeerURL(tc.in)
			follow = err == nil
		}
		if settings != follow {
			t.Errorf("%q: PUT /settings accepts=%v, Follow accepts=%v — one grammar, two graders",
				tc.in, settings, follow)
		}
		if settings != tc.ok {
			t.Errorf("%q: accepted=%v, want %v", tc.in, settings, tc.ok)
		}
	}
}
