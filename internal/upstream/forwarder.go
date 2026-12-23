package upstream

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/filter"
	"github.com/miekg/dns"
)

type Config struct {
	Upstreams   []string
	Strategy    string
	Timeout     time.Duration
	Conditional map[string][]string
}

type up struct {
	addr      string // Upstream.Canonical — identity, display, reuse key
	ex        exchanger
	ewmaMicro atomic.Int64
	fails     atomic.Int32
	downUntil atomic.Int64 // unix nano
}

// encryptedTimeout is the floor for a DoT or DoH exchange.
const encryptedTimeout = 5 * time.Second

func newUp(u Upstream, timeout time.Duration) *up {
	switch u.Scheme {
	case SchemeDoT:
		return &up{addr: u.Canonical, ex: newDoTExchanger(u, max(timeout, encryptedTimeout), nil)}
	case SchemeDoH:
		return &up{addr: u.Canonical, ex: newDoHExchanger(u, max(timeout, encryptedTimeout), nil)}
	default:
		return &up{addr: u.Canonical, ex: newPlainExchanger(u.Addr, timeout)}
	}
}

func (u *up) healthy(now time.Time) bool { return now.UnixNano() >= u.downUntil.Load() }

// markResult records the outcome of one exchange.
func (u *up) markResult(ok bool, latency time.Duration, now time.Time, timeoutMicro int64) {
	if ok {
		u.fails.Store(0)
		if u.downUntil.Swap(0) != 0 {
			slog.Info("upstream recovered", "addr", u.addr)
		}
		old := u.ewmaMicro.Load()
		u.ewmaMicro.Store((old*7 + latency.Microseconds()) / 8)
		return
	}
	u.ewmaMicro.Store(max(u.ewmaMicro.Load(), timeoutMicro))
	if u.fails.Add(1) >= 3 {
		until := now.Add(15 * time.Second)
		u.downUntil.Store(until.UnixNano())
		u.fails.Store(0)
		slog.Warn("upstream marked down", "addr", u.addr, "until", until)
	}
}

type failKey struct {
	name  string
	qtype uint16
}

// condTable is the conditional routing table: immutable once built, replaced
// wholesale by SetConditional.
type condTable struct {
	set    *filter.DomainSet
	routes map[string][]*up
}

type Forwarder struct {
	def      []*up
	cond     atomic.Pointer[condTable]
	strategy string
	timeout  time.Duration
	now      func() time.Time

	// cmu serialises writers of cond against each other.
	cmu sync.Mutex

	fmu       sync.Mutex
	failCache map[failKey]time.Time

	// closed records that Close has run, so a second call is a real no-op rather
	// than a second walk over every exchanger, and so an owner's lifecycle handling
	// can be asserted on.
	closed atomic.Bool
}

// Closed reports whether Close has been called.
func (f *Forwarder) Closed() bool { return f.closed.Load() }

// maxFailCacheEntries bounds failCache growth: once it's reached, New
// insertions trigger a sweep of expired entries before adding.
const maxFailCacheEntries = 4096

func New(cfg Config) (*Forwarder, error) {
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Second
	}
	if cfg.Strategy == "" {
		cfg.Strategy = "race"
	}
	switch cfg.Strategy {
	case "failover", "fastest", "race":
	default:
		return nil, fmt.Errorf("unknown strategy %q: must be one of failover, fastest, race", cfg.Strategy)
	}
	// Parsed here rather than by the caller so a Forwarder built directly in a test
	// takes exactly the grammar a stored setting does.
	ups, err := parseEntries(cfg.Upstreams)
	if err != nil {
		return nil, err
	}
	f := &Forwarder{strategy: cfg.Strategy, timeout: cfg.Timeout, now: time.Now, failCache: map[failKey]time.Time{}}
	for _, u := range ups {
		f.def = append(f.def, newUp(u, cfg.Timeout))
	}
	// The conditional table is built through the same path a runtime swap
	// takes, so there is one construction path and the existing
	// conditional-routing tests are the proof construction did not change.
	if err := f.SetConditional(cfg.Conditional); err != nil {
		return nil, err
	}
	return f, nil
}

// exchange sends m to u and records the outcome.
func (f *Forwarder) exchange(ctx context.Context, m *dns.Msg, u *up) (*dns.Msg, error) {
	// An upstream that was never asked has said nothing about its health.
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	start := f.now()
	r, err := u.ex.Exchange(ctx, m.Copy())
	ok := err == nil && r != nil
	// Only the transport outcome.
	f.markLatency(u, ok, start)
	if !ok {
		return nil, err
	}
	return r, nil
}

// upstreamQuery builds a fresh request so client-specific options stay local.
func upstreamQuery(q dns.Question, do bool) *dns.Msg {
	m := new(dns.Msg)
	m.Id = dns.Id()
	m.RecursionDesired = true
	m.Question = []dns.Question{q}
	m.SetEdns0(1232, do)
	return m
}

// formerr answers a message dnsaur cannot make sense of.
func formerr(req *dnssrv.Request) *dnssrv.Response {
	m := new(dns.Msg)
	m.SetRcode(req.Msg, dns.RcodeFormatError)
	return &dnssrv.Response{Msg: m, Decision: dnssrv.DecisionError}
}

func (f *Forwarder) markLatency(u *up, ok bool, start time.Time) {
	now := f.now()
	u.markResult(ok, now.Sub(start), now, f.timeout.Microseconds())
}

func (f *Forwarder) pick(qname string) []*up {
	if t := f.cond.Load(); t != nil {
		if matched, ok := t.set.Match(qname); ok {
			return t.routes[matched]
		}
	}
	return f.def
}

// SetConditional atomically replaces suffix routes without disturbing default
// upstreams. Serialize writers so concurrent updates cannot overwrite newer routes.
func (f *Forwarder) SetConditional(routes map[string][]string) error {
	f.cmu.Lock()
	defer f.cmu.Unlock()

	// Upstreams the outgoing table had and the new one does not are orphans: nothing
	// will route to them again, and each may be holding pooled TLS connections.
	closeOrphans := func(old *condTable, kept map[*up]bool) {
		if old == nil {
			return
		}
		for _, ups := range old.routes {
			for _, u := range ups {
				if !kept[u] {
					_ = u.ex.Close()
				}
			}
		}
	}

	if len(routes) == 0 {
		closeOrphans(f.cond.Load(), nil)
		f.cond.Store(nil)
		return nil
	}

	// Every *up this table will use, keyed by address.
	byAddr := map[string]*up{}
	old := f.cond.Load()
	if old != nil {
		for _, ups := range old.routes {
			for _, u := range ups {
				byAddr[u.addr] = u
			}
		}
	}

	t := &condTable{
		// One shared DomainSet across all suffixes so Match's
		// most-specific-wins gives deterministic longest-suffix routing,
		// instead of iterating per-suffix sets in randomized map order.
		set:    filter.NewDomainSet(),
		routes: make(map[string][]*up, len(routes)),
	}
	kept := map[*up]bool{}
	for suffix, addrs := range routes {
		if len(addrs) == 0 {
			// A suffix with no upstreams still claims the name: pick returns
			// an empty slice, every attempt fails, and the handler answers
			// SERVFAIL rather than falling through to the defaults.
			t.set.Add(suffix)
			t.routes[strings.ToLower(strings.TrimSuffix(suffix, "."))] = nil
			continue
		}
		t.set.Add(suffix)
		var ups []*up
		for _, a := range addrs {
			u, ok := byAddr[a]
			if !ok {
				// Zone forwarding (forwarder and stub zones) stays plaintext:
				// a is a bare address string, never a scheme URL.
				u = newUp(Upstream{Scheme: SchemePlain, Addr: a, Canonical: a}, f.timeout)
				byAddr[a] = u
			}
			ups = append(ups, u)
			kept[u] = true
		}
		t.routes[strings.ToLower(strings.TrimSuffix(suffix, "."))] = ups
	}
	closeOrphans(old, kept)
	f.cond.Store(t)
	return nil
}

// Close releases every upstream's transport.
func (f *Forwarder) Close() error {
	f.cmu.Lock()
	defer f.cmu.Unlock()
	if f.closed.Swap(true) {
		return nil // already closed; every exchanger's Close is a no-op by now
	}
	seen := map[*up]bool{}
	var first error
	closeAll := func(ups []*up) {
		for _, u := range ups {
			if seen[u] {
				continue // one *up can be named under several suffixes
			}
			seen[u] = true
			if err := u.ex.Close(); err != nil && first == nil {
				first = err
			}
		}
	}
	closeAll(f.def)
	if t := f.cond.Load(); t != nil {
		for _, ups := range t.routes {
			closeAll(ups)
		}
	}
	return first
}

func (f *Forwarder) condTableLoad() *condTable { return f.cond.Load() }

func (f *Forwarder) Handler() dnssrv.Handler {
	return dnssrv.HandlerFunc(func(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
		// Exactly one question, or nothing leaves this server.
		if len(req.Msg.Question) != 1 {
			return formerr(req), nil
		}
		k := failKey{req.QName(), req.QType()}
		f.fmu.Lock()
		until, failed := f.failCache[k]
		if failed {
			if f.now().Before(until) {
				f.fmu.Unlock()
				return dnssrv.Servfail(req), nil // RFC 9520
			}
			delete(f.failCache, k) // expired: prune on read
		}
		f.fmu.Unlock()
		candidates := f.pick(req.QName())
		var healthy []*up
		for _, u := range candidates {
			if u.healthy(f.now()) {
				healthy = append(healthy, u)
			}
		}
		if len(healthy) == 0 {
			healthy = candidates // all down: try anyway rather than refusing
		}
		var do bool
		if opt := req.Msg.IsEdns0(); opt != nil {
			do = opt.Do()
		}
		out := upstreamQuery(req.Msg.Question[0], do)
		var r *dns.Msg
		var lastErr error
		var winner *up
		switch f.strategy {
		case "race":
			r, winner, lastErr = f.race(ctx, out, healthy)
		default: // failover, fastest
			ordered := healthy
			if f.strategy == "fastest" {
				ordered = append([]*up{}, healthy...)
				slices.SortFunc(ordered, func(a, b *up) int {
					return cmp.Compare(a.ewmaMicro.Load(), b.ewmaMicro.Load())
				})
			}
			for _, u := range ordered {
				if r, lastErr = f.exchange(ctx, out, u); lastErr == nil && r.Rcode != dns.RcodeServerFailure {
					winner = u
					break
				}
				r = nil
			}
		}
		if r == nil {
			f.fmu.Lock()
			if len(f.failCache) >= maxFailCacheEntries {
				now := f.now()
				for kk, until := range f.failCache {
					if !now.Before(until) {
						delete(f.failCache, kk)
					}
				}
			}
			f.failCache[k] = f.now().Add(30 * time.Second)
			f.fmu.Unlock()
			if lastErr == nil {
				lastErr = errors.New("all upstreams failed")
			}
			return nil, lastErr
		}
		// The reply came back wearing the ID upstreamQuery minted.
		r.Id = req.Msg.Id
		return &dnssrv.Response{Msg: r, Decision: dnssrv.DecisionForwarded, Upstream: winner.addr}, nil
	})
}

// race queries all ups concurrently and returns the first success.
func (f *Forwarder) race(ctx context.Context, m *dns.Msg, ups []*up) (*dns.Msg, *up, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		r   *dns.Msg
		u   *up
		err error
	}
	ch := make(chan result, len(ups))
	for _, u := range ups {
		go func(u *up) {
			// dnssrv.Recover wraps the handler's own goroutine, and this is
			// not it: a panic below the transport seam has nothing between
			// it and the runtime, and takes the whole server down rather
			// than one query. Reported as a failure of this attempt, so the
			// other upstreams still decide the query.
			defer func() {
				if p := recover(); p != nil {
					slog.Error("panic in upstream exchange", "addr", u.addr, "panic", p)
					ch <- result{nil, u, fmt.Errorf("upstream %s: panic: %v", u.addr, p)}
				}
			}()
			r, err := f.exchange(ctx, m, u)
			ch <- result{r, u, err}
		}(u)
	}
	var lastErr error
	for range ups {
		res := <-ch
		if res.err == nil && res.r.Rcode != dns.RcodeServerFailure {
			return res.r, res.u, nil
		}
		lastErr = res.err
	}
	return nil, nil, lastErr
}
