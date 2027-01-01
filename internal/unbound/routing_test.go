package unbound

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/dnstest"
	"github.com/miekg/dns"
)

// Run with DNSAUR_TEST_UNBOUND=/path/to/unbound go test -count=1 ./internal/unbound.
func startEngine(t *testing.T, binary, routes string) string {
	t.Helper()
	dir := t.TempDir()
	pc, ln := dnstest.ListenPair(t)
	addr := ln.Addr().String()
	conf := fmt.Sprintf(`server:
    interface: %s
    username: ""
    chroot: ""
    directory: "%s"
    pidfile: ""
    use-syslog: no
    do-ip6: no
    do-not-query-localhost: no
    module-config: "iterator"
    local-data: "probe.invalid. 60 IN A 192.0.2.53"
%s`, strings.Replace(addr, ":", "@", 1), dir, routes)
	path := filepath.Join(dir, "unbound.conf")
	err := os.WriteFile(path, []byte(conf), 0o600)
	_ = ln.Close()
	_ = pc.Close()
	if err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	cmd := exec.CommandContext(t.Context(), binary, "-d", "-c", path)
	cmd.Stderr = &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	var exit error
	go func() { exit = cmd.Wait(); close(done) }()
	t.Cleanup(func() {
		<-done
		if t.Failed() {
			t.Log(log.String())
		}
	})

	client := &dns.Client{Timeout: 100 * time.Millisecond}
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		r, _, err := client.ExchangeContext(t.Context(), new(dns.Msg).SetQuestion("probe.invalid.", dns.TypeA), addr)
		if err == nil && len(r.Answer) == 1 {
			if a, ok := r.Answer[0].(*dns.A); ok && a.A.String() == "192.0.2.53" {
				return addr
			}
		}
		select {
		case <-done:
			t.Fatalf("unbound exited during startup: %v", exit)
		case <-time.After(20 * time.Millisecond):
		}
	}
	t.Fatal("unbound DNS probe timed out")
	return ""
}

func TestRealRouting(t *testing.T) {
	binary := os.Getenv("DNSAUR_TEST_UNBOUND")
	if binary == "" {
		t.Skip("set DNSAUR_TEST_UNBOUND to run the real engine")
	}
	var defaultHits, privateHits, localHits, retries, failures atomic.Int32
	public := dnstest.Serve(t, func(w dns.ResponseWriter, m *dns.Msg) {
		defaultHits.Add(1)
		r := new(dns.Msg).SetReply(m)
		r.RecursionAvailable = true
		name := m.Question[0].Name
		if name != "alias.outer.example." {
			t.Errorf("unexpected default upstream query: %v", m.Question)
		}
		r.Answer = []dns.RR{&dns.CNAME{
			Hdr:    dns.RR_Header{Name: name, Rrtype: dns.TypeCNAME, Class: dns.ClassINET, Ttl: 300},
			Target: "app.corp.example.",
		}}
		_ = w.WriteMsg(r)
	})
	private := dnstest.Serve(t, func(w dns.ResponseWriter, m *dns.Msg) {
		privateHits.Add(1)
		r := new(dns.Msg).SetReply(m)
		r.RecursionAvailable = true
		switch m.Question[0].Name {
		case "missing.corp.example.":
			r.Rcode = dns.RcodeNameError
		case "broken.corp.example.":
			failures.Add(1)
			r.Rcode = dns.RcodeServerFailure
		case "app.corp.example.":
			if _, udp := w.RemoteAddr().(*net.UDPAddr); udp {
				retries.Add(1)
				r.Truncated = true
			} else {
				r.Answer = []dns.RR{answerA(m, "192.0.2.2")}
			}
		default:
			t.Errorf("unexpected private upstream query: %v", m.Question)
		}
		_ = w.WriteMsg(r)
	})
	local := dnstest.Serve(t, func(w dns.ResponseWriter, m *dns.Msg) {
		hit := localHits.Add(1)
		r := new(dns.Msg).SetReply(m)
		r.Authoritative = true
		r.Answer = []dns.RR{answerA(m, fmt.Sprintf("192.0.2.%d", 10+hit))}
		_ = w.WriteMsg(r)
	})
	engine := startEngine(t, binary, fmt.Sprintf(`forward-zone:
    name: "."
    forward-addr: %s
    forward-first: no
forward-zone:
    name: "corp.example."
    forward-addr: %s
    forward-first: no
stub-zone:
    name: "local.corp.example."
    stub-addr: %s
    stub-first: no
    stub-no-cache: yes
`, strings.Replace(public, ":", "@", 1), strings.Replace(private, ":", "@", 1), strings.Replace(local, ":", "@", 1)))

	lookup := func(name string, rcode int, ip string) {
		t.Helper()
		c := &dns.Client{Timeout: 5 * time.Second}
		r, _, err := c.ExchangeContext(t.Context(), new(dns.Msg).SetQuestion(name, dns.TypeA), engine)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if r.Rcode != rcode {
			t.Fatalf("%s: want %s, got %v", name, dns.RcodeToString[rcode], r)
		}
		if ip == "" {
			return
		}
		for _, rr := range r.Answer {
			if a, ok := rr.(*dns.A); ok && a.A.String() == ip {
				return
			}
		}
		t.Fatalf("%s: want %s, got %v", name, ip, r)
	}

	lookup("alias.outer.example.", dns.RcodeSuccess, "192.0.2.2")
	if retries.Load() != 1 || privateHits.Load() != 2 {
		t.Fatalf("want UDP then TCP at private server, got %d UDP in %d queries", retries.Load(), privateHits.Load())
	}
	lookup("app.corp.example.", dns.RcodeSuccess, "192.0.2.2")
	lookup("alias.outer.example.", dns.RcodeSuccess, "192.0.2.2")
	if privateHits.Load() != 2 || defaultHits.Load() != 1 {
		t.Fatalf("warm lookups reached upstream: %d private, %d default total", privateHits.Load(), defaultHits.Load())
	}

	lookup("pc.local.corp.example.", dns.RcodeSuccess, "192.0.2.11")
	lookup("pc.local.corp.example.", dns.RcodeSuccess, "192.0.2.12")
	lookup("missing.corp.example.", dns.RcodeNameError, "")
	lookup("broken.corp.example.", dns.RcodeServerFailure, "")
	if failures.Load() == 0 || defaultHits.Load() != 1 {
		t.Fatalf("failed route: %d failed queries, %d default total", failures.Load(), defaultHits.Load())
	}
}

func answerA(m *dns.Msg, ip string) *dns.A {
	return &dns.A{Hdr: dns.RR_Header{Name: m.Question[0].Name, Rrtype: dns.TypeA, Class: dns.ClassINET, Ttl: 300}, A: net.ParseIP(ip)}
}
