package zones

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Answering a peer that notifies us: the gate that decides whether an arriving
// NOTIFY is one this server should act on, and what to say when it is not.

// notifyRefusal is why a NOTIFY will not be acted on, and what to say about it.
type notifyRefusal struct {
	rcode    int
	tsigCode uint16 // dns.RcodeBadKey/BadSig/BadTime, or 0 for no TSIG error RR
	reason   string // the log line
}

// notifyThrottle is the shortest interval between two SOA probes for one zone.
const notifyThrottle = 5 * time.Second

// deferredProbeTick is how often a deferred NOTIFY re-reads the clock while it waits
// for its window to close.
const deferredProbeTick = 20 * time.Millisecond

// Refreshes is the half of *Refresher this needs, taken as an interface so a
// test can drive the gate without a Transferrer or a live primary.
type Refreshes interface {
	Refresh(ctx context.Context, zoneID int64) (TransferResult, error)
}

// Probes is the half of *Transferrer NotifyServer needs to decide whether a NOTIFY's
// zone has actually moved before transferring it.
type Probes interface {
	ProbeSerial(ctx context.Context, z store.Zone) (uint32, netip.AddrPort, error)
}

// NotifyServer answers a peer that notifies us.
type NotifyServer struct {
	res       *Resolver
	zs        store.ZoneStore
	refresher Refreshes
	// probes is nil only in a server built without WithNotifyProbes; see
	// Probes' doc comment. App wires it.
	probes Probes
	dnsRes Lookup
	keys   TSIGKeys
	// now is the clock admit and a BADTIME reply's timestamp read.
	now func() time.Time

	// mu guards per-zone state and serializes stop with wg.Add.
	// Release it before network I/O so slow primaries cannot block other zones.
	mu      sync.Mutex
	states  map[int64]*notifyState
	stopped bool

	// work is the context every goroutine ServeNotify starts runs under, and wg
	// counts them.
	work     context.Context
	stopWork context.CancelFunc
	wg       sync.WaitGroup
}

// NotifyServerOption configures a NotifyServer at construction.
type NotifyServerOption func(*NotifyServer)

// WithNotifyServerNow replaces the clock the gate reads. Production leaves it
// alone and gets time.Now.
func WithNotifyServerNow(now func() time.Time) NotifyServerOption {
	return func(n *NotifyServer) { n.now = now }
}

// WithNotifyProbes attaches the SOA probe a NOTIFY's zone is checked against before
// it is transferred.
func WithNotifyProbes(p Probes) NotifyServerOption {
	return func(n *NotifyServer) { n.probes = p }
}

// WithNotifyServerResolver replaces the resolver ParsePrimaries uses to resolve a
// hostname primary.
func WithNotifyKeys(keys TSIGKeys) NotifyServerOption {
	return func(n *NotifyServer) { n.keys = keys }
}

func WithNotifyServerResolver(res Lookup) NotifyServerOption {
	return func(n *NotifyServer) { n.dnsRes = res }
}

// NewNotifyServer returns the handler dnssrv routes NOTIFY to.
func NewNotifyServer(r *Resolver, zs store.ZoneStore, rf Refreshes, opts ...NotifyServerOption) *NotifyServer {
	n := &NotifyServer{
		res: r, zs: zs, refresher: rf, now: time.Now,
		states: make(map[int64]*notifyState),
	}
	// Not derived from a caller's context on purpose: the work must outlive
	// the request that started it (RFC 1996 §4.7 replies first and acts
	// after), and the only thing allowed to end it is Run.
	n.work, n.stopWork = context.WithCancel(context.Background())
	for _, opt := range opts {
		opt(n)
	}
	if n.probes == nil {
		// Warn at startup so missing probes are visible before the first NOTIFY.
		slog.Warn("notify: built without an SOA probe, every notify will transfer unconditionally")
	}
	return n
}

// decideZone runs the checks that need nothing but the message and the served
// snapshot: qtype, apex, type, enabled.
func (n *NotifyServer) decideZone(m *dns.Msg) (*Zone, *notifyRefusal) {
	if len(m.Question) != 1 || m.Question[0].Qtype != dns.TypeSOA {
		return nil, &notifyRefusal{rcode: dns.RcodeFormatError, reason: "not a single SOA question"}
	}
	// The snapshot, never the store: a gate that read the store would decide from
	// data this server is not currently serving.
	z := n.res.Snapshot().Apex(qnameOf(m))
	if z == nil {
		return nil, &notifyRefusal{rcode: dns.RcodeNotAuth, reason: "no such zone"}
	}
	// Accept NOTIFY only for zones that pull from a master.
	if !pullsFromAMaster(z.Type) {
		return nil, &notifyRefusal{rcode: dns.RcodeNotAuth, reason: "zone is type " + z.Type}
	}
	if !z.Enabled {
		return nil, &notifyRefusal{rcode: dns.RcodeNotAuth, reason: "zone is disabled"}
	}
	return z, nil
}

// decidePeer runs the checks about *who sent this*, against a zone decideZone has
// already accepted and primaries the caller resolved.
func (n *NotifyServer) decidePeer(ctx context.Context, z *Zone, peer netip.Addr, primaries []netip.AddrPort, key string, tsigErr error) *notifyRefusal {
	// RFC 1996 §3.10 says to ignore a NOTIFY from a host that is not a known master.
	// dnsaur returns REFUSED for this case.
	if !notifyPeerAllowed(primaries, peer) && !n.signedByZoneKey(ctx, z, key, tsigErr) {
		return &notifyRefusal{rcode: dns.RcodeRefused, reason: "source is not a configured primary"}
	}

	if tsigErr != nil {
		switch {
		case errors.Is(tsigErr, dns.ErrSecret), errors.Is(tsigErr, dns.ErrKeyAlg):
			return &notifyRefusal{rcode: dns.RcodeRefused, tsigCode: dns.RcodeBadKey, reason: "unknown TSIG key"}
		case errors.Is(tsigErr, dns.ErrSig):
			return &notifyRefusal{rcode: dns.RcodeRefused, tsigCode: dns.RcodeBadSig, reason: "TSIG did not verify"}
		case errors.Is(tsigErr, dns.ErrTime):
			return &notifyRefusal{rcode: dns.RcodeRefused, tsigCode: dns.RcodeBadTime, reason: "TSIG outside the fudge window"}
		case errors.Is(tsigErr, dnssrv.ErrTSIGUnsigned):
			// An absent signature is only a refusal for a zone that requires one.
			if z.TSIGKeyID != 0 {
				return &notifyRefusal{rcode: dns.RcodeRefused, reason: "zone requires TSIG and the message is unsigned"}
			}
		default:
			// dnssrv.ErrTSIGUnavailable (this server has no key store, so nothing
			// verified the message) and a key lookup that failed because the store
			// failed.
			return &notifyRefusal{rcode: dns.RcodeServerFailure, reason: "TSIG check failed: " + tsigErr.Error()}
		}
	}
	return nil
}

// notifyPeerAllowed reports whether peer is one of the zone's primaries.
func notifyPeerAllowed(primaries []netip.AddrPort, peer netip.Addr) bool {
	peer = peer.Unmap()
	for _, ap := range primaries {
		if ap.Addr().Unmap() == peer {
			return true
		}
	}
	return false
}

// signedByZoneKey reports whether this message verified under the key the zone
// itself names — the one thing that can stand in for a source address (see
// decidePeer).
func (n *NotifyServer) signedByZoneKey(ctx context.Context, z *Zone, key string, tsigErr error) bool {
	if tsigErr != nil || key == "" || z.TSIGKeyID == 0 || n.keys == nil {
		return false
	}
	k, ok, err := n.keys.Get(ctx, z.TSIGKeyID)
	if err != nil {
		slog.Debug("resolving a zone's tsig key for a notify failed",
			"zone", z.Name, "key", z.TSIGKeyID, "err", err)
		return false
	}
	// Canonical on both sides for the reason acl.go canonicalises: the stored
	// name, the verified name and a hand-typed one are three spellings of one
	// thing, and comparing any two literally is a match that silently fails.
	return ok && dns.CanonicalName(k.Name) == dns.CanonicalName(key)
}

// ServeNotify answers one NOTIFY, then acts on it.
func (n *NotifyServer) ServeNotify(ctx context.Context, w dns.ResponseWriter, m *dns.Msg, key string, tsigErr error) {
	peer := peerAddr(w)

	// The cheap, purely local checks first — qtype, apex, type, enabled — and only
	// then the primaries.
	z, ref := n.decideZone(m)
	if ref == nil {
		ref = n.decidePeer(ctx, z, peer, n.primariesFor(ctx, z, peer), key, tsigErr)
	}
	if ref != nil {
		slog.Debug("notify refused", "peer", peer, "qname", qnameOf(m),
			"rcode", dns.RcodeToString[ref.rcode], "reason", ref.reason)
		if err := writeRefusal(w, m, ref.rcode, ref.tsigCode, n.now(), key, tsigErr); err != nil {
			slog.Debug("writing a notify refusal failed", "peer", peer, "err", err)
		}
		return
	}

	reply := new(dns.Msg)
	reply.SetReply(m)
	reply.Authoritative = true
	signIfVerified(reply, m, key, tsigErr)
	if err := w.WriteMsg(reply); err != nil {
		// The peer has gone; there is nothing to act on its behalf for, but
		// the zone may still be behind, so the work goes ahead anyway.
		slog.Debug("writing a notify reply failed", "peer", peer, "err", err)
	}

	// The throttle is on the work, never on the reply above.
	run, deferred := n.admit(z.ID)
	switch {
	case run:
	case deferred:
		slog.Debug("notify deferred to the end of the throttle window",
			"zone", z.Name, "peer", peer)
		// Not ctx, and not the request's goroutine: this waits out the rest of
		// the window before it does anything, and the request is long gone by
		// then. See startWork.
		if !n.startWork(func(workCtx context.Context) {
			if !n.claimDeferred(workCtx, z.ID) {
				return
			}
			n.pass(workCtx, z)
		}) {
			n.dropDeferred(z.ID)
			slog.Debug("notify work skipped: the server is shutting down",
				"zone", z.Name, "peer", peer)
		}
		return
	default:
		slog.Debug("notify throttled: a pass is already owed for this window",
			"zone", z.Name, "peer", peer)
		return
	}

	// Use the server lifetime because the request context ends when ServeNotify
	// returns.
	if !n.startWork(func(workCtx context.Context) { n.pass(workCtx, z) }) {
		n.abandonWindow(z.ID)
		slog.Debug("notify work skipped: the server is shutting down",
			"zone", z.Name, "peer", peer)
	}
}

// pass is the work one admitted NOTIFY causes.
func (n *NotifyServer) pass(ctx context.Context, z *Zone) {
	row, err := n.zs.Zone(ctx, z.ID)
	if err != nil {
		slog.Warn("reading a zone after a notify failed", "zone", z.Name, "err", err)
		return
	}
	n.act(ctx, row)
}

// Run processes pending refreshes until shutdown. Work scheduled by NOTIFY can
// outlive the request.
func (n *NotifyServer) Run(ctx context.Context) {
	<-ctx.Done()
	n.mu.Lock()
	n.stopped = true
	n.mu.Unlock()
	n.stopWork()
	n.wg.Wait()
}

// startWork runs f in a goroutine this server's lifetime covers, and reports whether
// it started one at all.
func (n *NotifyServer) startWork(f func(context.Context)) bool {
	n.mu.Lock()
	if n.stopped {
		n.mu.Unlock()
		return false
	}
	n.wg.Add(1)
	n.mu.Unlock()
	go func() {
		defer n.wg.Done()
		workCtx, cancel := context.WithTimeout(n.work, dnssrv.TransferTimeout)
		defer cancel()
		f(workCtx)
	}()
	return true
}

// act is what a NOTIFY causes, after the reply has already gone out.
func (n *NotifyServer) act(ctx context.Context, z store.Zone) {
	// A zone that has never transferred is not a serial question.
	if n.probes == nil {
		slog.Warn("notify: no SOA probe configured, transferring unconditionally",
			"zone", z.Name)
	}
	if z.RefreshedAt != 0 && n.probes != nil {
		remote, from, err := n.probes.ProbeSerial(ctx, z)
		if err != nil {
			slog.Warn("SOA probe after a notify failed", "zone", z.Name, "err", err)
			return
		}
		if !SerialNewer(remote, z.SOASerial) {
			// The NOTIFY was true and we were already current. RFC 1996 calls
			// it a hint, and this is the hint being correctly declined.
			slog.Debug("notify: already current",
				"zone", z.Name, "serial", z.SOASerial, "primary", from)
			return
		}
		slog.Info("notify: primary is ahead, transferring",
			"zone", z.Name, "ours", z.SOASerial, "theirs", remote, "primary", from)
	}
	if _, err := n.refresher.Refresh(ctx, z.ID); err != nil {
		slog.Warn("transfer after a notify failed", "zone", z.Name, "err", err)
	}
}

// notifyState is what this server remembers between NOTIFYs for one zone: the
// throttle window, whether a NOTIFY was suppressed inside it, and the last
// resolution of a hostname primary.
type notifyState struct {
	// opened is when the current throttle window began; deferred records that
	// a NOTIFY arrived while it was open.
	opened   time.Time
	deferred bool
	// primaries is the last resolution of this zone's primaries, and when it was
	// made; see primariesFor.
	primaries   []netip.AddrPort
	primariesAt time.Time
}

// stateFor returns the zone's state, creating it on first sight. The caller
// holds n.mu.
func (n *NotifyServer) stateFor(zoneID int64) *notifyState {
	st, ok := n.states[zoneID]
	if !ok {
		st = &notifyState{}
		n.states[zoneID] = st
	}
	return st
}

// admit limits concurrent NOTIFY work and coalesces probes for the same zone.
func (n *NotifyServer) admit(zoneID int64) (run, deferred bool) {
	now := n.now()
	n.mu.Lock()
	defer n.mu.Unlock()
	st := n.stateFor(zoneID)
	if !st.opened.IsZero() && now.Sub(st.opened) < notifyThrottle {
		if st.deferred {
			return false, false
		}
		st.deferred = true
		return false, true
	}
	st.opened = now
	st.deferred = false
	return true, false
}

// abandonWindow drops the window admit just opened, for the caller that was
// given one and then could not use it: a NOTIFY admitted after Run has already
// stopped the server. Leaving it standing would throttle the zone against a
// pass that never happened.
func (n *NotifyServer) abandonWindow(zoneID int64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	st := n.stateFor(zoneID)
	st.opened, st.deferred = time.Time{}, false
}

// dropDeferred forgets the pass a suppressed NOTIFY put on the end of the window,
// for the same reason abandonWindow exists: nothing is going to make it.
func (n *NotifyServer) dropDeferred(zoneID int64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.stateFor(zoneID).deferred = false
}

// claimDeferred waits out the rest of the zone's window and then takes the pass it
// owes, opening the next window as it does.
func (n *NotifyServer) claimDeferred(ctx context.Context, zoneID int64) bool {
	if !n.waitOutWindow(ctx, zoneID) {
		return false
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	st := n.stateFor(zoneID)
	if !st.deferred {
		return false
	}
	st.opened = n.now()
	st.deferred = false
	return true
}

// waitOutWindow blocks until the zone's current throttle window has closed,
// and reports whether it got there rather than being cut short by ctx.
func (n *NotifyServer) waitOutWindow(ctx context.Context, zoneID int64) bool {
	for {
		n.mu.Lock()
		opened := n.stateFor(zoneID).opened
		n.mu.Unlock()
		left := notifyThrottle - n.now().Sub(opened)
		if left <= 0 {
			return true
		}
		if left > deferredProbeTick {
			left = deferredProbeTick
		}
		t := time.NewTimer(left)
		select {
		case <-ctx.Done():
			t.Stop()
			return false
		case <-t.C:
		}
	}
}

// primariesFor is the address list decidePeer matches an arriving NOTIFY's source
// against.
func (n *NotifyServer) primariesFor(ctx context.Context, z *Zone, peer netip.Addr) []netip.AddrPort {
	literals, names, err := PrimaryLiterals(z.Primaries)
	if err != nil {
		// Fails closed: an unparseable list matches nobody. The API validates
		// on write, so reaching this means a hand-edited row.
		slog.Debug("a zone's primaries will not parse; refusing every notify for it",
			"zone", z.Name, "err", err)
		return nil
	}
	if !names || notifyPeerAllowed(literals, peer) {
		return literals
	}
	now := n.now()
	n.mu.Lock()
	if st := n.stateFor(z.ID); !st.primariesAt.IsZero() && now.Sub(st.primariesAt) < notifyThrottle {
		cached := st.primaries
		n.mu.Unlock()
		return cached
	}
	n.mu.Unlock()

	aps, err := ParsePrimaries(ctx, n.dnsRes, z.Primaries)
	if err != nil {
		// Debug, not Warn: this runs once per arriving packet, so a Warn here is one
		// log line per packet from any source that can spell the zone's name.
		slog.Debug("resolving a zone's primaries for a notify failed",
			"zone", z.Name, "err", err)
		aps = literals
	}
	n.mu.Lock()
	st := n.stateFor(z.ID)
	st.primaries, st.primariesAt = aps, now
	n.mu.Unlock()
	return aps
}
