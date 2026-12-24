package qlog

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"testing"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/miekg/dns"
)

const keepalived = `[{"domain":"LocalHost.","clients":"10.0.1.11, 10.0.1.12, 10.0.1.13, 10.0.1.14","qtype":"a","rcode":"noerror"}]`

func TestQueryLogExclusions(t *testing.T) {
	fs := &fakeQLStore{}
	l := New(fs, Options{Privacy: "anon"})
	live, unsubscribe := l.Subscribe()
	defer unsubscribe()
	rules, err := ParseExclusions(keepalived)
	if err != nil {
		t.Fatal(err)
	}
	l.SetExclusions(rules)

	var response *dnssrv.Response
	var failure error
	h := l.Middleware()(dnssrv.HandlerFunc(func(context.Context, *dnssrv.Request) (*dnssrv.Response, error) {
		return response, failure
	}))
	var streamed []string
	for _, tc := range []struct {
		ip, name string
		qtype    uint16
		rcode    int
		logged   bool
	}{
		{"10.0.1.11", "localhost", dns.TypeA, dns.RcodeSuccess, false},
		{"10.0.1.12", "LOCALHOST", dns.TypeA, dns.RcodeSuccess, false},
		{"::ffff:10.0.1.13", "localhost", dns.TypeA, dns.RcodeSuccess, false},
		{"10.0.1.14", "localhost", dns.TypeA, dns.RcodeSuccess, false},
		{"10.0.1.15", "localhost", dns.TypeA, dns.RcodeSuccess, true},
		{"10.0.1.11", "other", dns.TypeA, dns.RcodeSuccess, true},
		{"10.0.1.11", "localhost", dns.TypeAAAA, dns.RcodeSuccess, true},
		{"10.0.1.11", "localhost", dns.TypeA, dns.RcodeNameError, true},
		{"10.0.1.11", "localhost", dns.TypeA, dns.RcodeServerFailure, true},
		{"10.0.1.11", "localhost", dns.TypeA, -1, true},
	} {
		msg := new(dns.Msg).SetQuestion(dns.Fqdn(tc.name), tc.qtype)
		if tc.rcode == -1 {
			response, failure = nil, errors.New("upstream unavailable")
		} else {
			response, failure = &dnssrv.Response{Msg: new(dns.Msg).SetRcode(msg, tc.rcode), Decision: dnssrv.DecisionForwarded}, nil
		}
		got, err := h.ServeDNS(t.Context(), &dnssrv.Request{Msg: msg, ClientIP: netip.MustParseAddr(tc.ip)})
		if got != response || err != failure {
			t.Fatalf("resolution changed for %+v: %v, %v", tc, got, err)
		}
		select {
		case entry := <-live:
			if !tc.logged || entry.ClientIP != "10.0.1.0" {
				t.Fatalf("unexpected live entry for %+v: %+v", tc, entry)
			}
			streamed = append(streamed, entry.RCode)
		default:
			if tc.logged {
				t.Fatalf("missing live entry for %+v", tc)
			}
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	l.Run(ctx) // drain the queue
	var stored []string
	for _, e := range fs.entries() {
		stored = append(stored, e.RCode)
	}
	want := []string{"NOERROR", "NOERROR", "NOERROR", "NXDOMAIN", "SERVFAIL", "SERVFAIL"}
	if !slices.Equal(stored, want) || !slices.Equal(streamed, want) || l.Dropped() != 0 {
		t.Fatalf("live %v, stored %v, dropped %d", streamed, stored, l.Dropped())
	}
}

func TestExclusionAlternatives(t *testing.T) {
	x, err := ParseExclusions(`[
		{"domain":"*.Example.org.","clients":"10.0.1.0/24, 2001:db8::/32"},
		{"domain":"example.org","disabled":true},
		{"qtype":"TXT","rcode":"NXDOMAIN"}
	]`)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, ip, qtype, rcode string
		match                  bool
	}{
		{"a.example.org", "10.0.1.3", "A", "NOERROR", true},
		{"a.b.example.org", "2001:db8::1", "AAAA", "NOERROR", true},
		{"example.org", "10.0.1.3", "A", "NOERROR", false},
		{"badexample.org", "10.0.1.3", "A", "NOERROR", false},
		{"a.example.org", "2001:db9::1", "A", "NOERROR", false},
		{"other", "10.0.2.1", "TXT", "NXDOMAIN", true},
		{"other", "10.0.2.1", "TXT", "NOERROR", false},
	} {
		if x.matches(tc.name, netip.MustParseAddr(tc.ip), tc.qtype, tc.rcode) != tc.match {
			t.Errorf("unexpected result for %+v", tc)
		}
	}
}

func BenchmarkQueryLogExclusion(b *testing.B) {
	x, err := ParseExclusions(keepalived)
	if err != nil {
		b.Fatal(err)
	}
	ip := netip.MustParseAddr("10.0.1.14")
	for _, name := range []string{"localhost", "other.example"} {
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				x.matches(name, ip, "A", "NOERROR")
			}
		})
	}
}
