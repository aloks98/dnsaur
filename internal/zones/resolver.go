package zones

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Resolver serves queries authoritatively from the zones this server holds.
type Resolver struct {
	zs   store.ZoneStore
	snap atomic.Pointer[Index]
	// rmu serialises Reload against itself.
	rmu sync.Mutex
	// now is the clock Answer is given, injected rather than read inside the zone so
	// "this secondary's data has expired" is a decision a test can drive instead of
	// one it has to wait for.
	now func() time.Time
}

// ResolverOption configures a Resolver at construction.
type ResolverOption func(*Resolver)

// WithNow replaces the clock the Resolver reads when deciding whether a secondary's
// data has expired.
func WithNow(now func() time.Time) ResolverOption {
	return func(r *Resolver) { r.now = now }
}

// NewResolver returns a Resolver with an empty snapshot; call Reload before
// serving traffic.
func NewResolver(zs store.ZoneStore, opts ...ResolverOption) *Resolver {
	r := &Resolver{zs: zs, now: time.Now}
	for _, opt := range opts {
		opt(r)
	}
	r.snap.Store(NewIndex(nil))
	return r
}

// Reload builds and atomically publishes the complete zone index. Hold rmu across
// both reads and the swap so a slow reload cannot overwrite a newer snapshot and
// leak local queries upstream. Concurrent writes trigger another reload to reconcile
// the two reads. Queries never take this lock.
func (r *Resolver) Reload(ctx context.Context) error {
	r.rmu.Lock()
	defer r.rmu.Unlock()
	zs, err := r.zs.Zones(ctx)
	if err != nil {
		return err
	}
	all, err := r.zs.AllRecords(ctx)
	if err != nil {
		return err
	}
	built := make([]Zone, len(zs))
	for i, z := range zs {
		built[i] = NewZone(z, all[z.ID])
	}
	r.snap.Store(NewIndex(built))
	return nil
}

// Snapshot returns the Index currently being served — the same one Middleware
// answers queries from, and the whole of what a zone transfer reads.
func (r *Resolver) Snapshot() *Index { return r.snap.Load() }

// Middleware finds the zone authoritative for the queried name and answers from it.
func (r *Resolver) Middleware() dnssrv.Middleware {
	return func(next dnssrv.Handler) dnssrv.Handler {
		return dnssrv.HandlerFunc(func(ctx context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
			// Every record this server holds is class IN — zone_records has no class
			// column and ToRR writes IN into every line it builds — so a CH or HS
			// question is not one a zone here can answer.
			if len(req.Msg.Question) > 0 && req.Msg.Question[0].Qclass != dns.ClassINET {
				return next.ServeDNS(ctx, req)
			}
			idx := r.snap.Load()
			z := idx.Find(req.QName())
			if z == nil {
				return next.ServeDNS(ctx, req)
			}
			m := new(dns.Msg)
			m.SetReply(req.Msg)
			if !z.Answer(m, req.QName(), req.QType(), r.now().UnixMilli()) {
				// Forwarder and stub zones route the suffix without answering
				// authoritatively.
				return next.ServeDNS(ctx, req)
			}
			// A zone that answered SERVFAIL did not answer authoritatively — it
			// declined to, which is the whole point (see Zone.Serving).
			decision := dnssrv.DecisionAuthoritative
			if m.Rcode == dns.RcodeServerFailure {
				decision = dnssrv.DecisionError
			}
			return &dnssrv.Response{Msg: m, Decision: decision}, nil
		})
	}
}
