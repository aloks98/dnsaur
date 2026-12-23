package zones

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
	"golang.org/x/sync/errgroup"
)

// The outbound half of NOTIFY: deciding who to tell when a zone this server owns has
// changed, and driving the durable queue that tracks it.

// MaxNotifyAttempts is how many times one round is tried before it rests.
const MaxNotifyAttempts = 5

const notifyBaseBackoff = 5 * time.Second

// notifySendConcurrency is how many targets one pass may be sending to at
// once. See Pass.
const notifySendConcurrency = 8

// notifyTick is how often the pass runs without a Wake.
const notifyTick = 5 * time.Second

// Sender is the one message-sending step, taken as an interface so the pass
// can be tested without a socket. notifysend.go's udpSender is the real
// implementation, and NewNotifier defaults to it — WithNotifySender is for
// tests, so production never has to remember to supply one.
type Sender interface {
	Send(ctx context.Context, target NotifyTarget, zone string, key *store.TSIGKey) error
}

// Notifier decides who to tell when a zone changes, and drives the durable
// zone_notifies queue that tracks it.
type Notifier struct {
	zs   store.ZoneStore
	ns   store.NotifyStore
	keys TSIGKeys

	// now is the clock the pass is decided against, injected for the same
	// reason Refresher's is: a test that cannot move time can only test a
	// schedule by waiting for it.
	now    func() time.Time
	sender Sender

	// replicaTargets adds registered replicas to every primary zone's
	// notify_to targets. A nil callback leaves only the explicit targets.
	replicaTargets ReplicaTargets

	// wake is buffered to exactly one, which is what makes Wake both
	// non-blocking and coalescing: a pending wake already in the channel
	// absorbs every further Wake until Run drains it.
	wake chan struct{}
}

// NotifyOption configures a Notifier at construction.
type NotifyOption func(*Notifier)

// WithNotifyNow replaces the clock the pass is decided against.
func WithNotifyNow(now func() time.Time) NotifyOption {
	return func(n *Notifier) { n.now = now }
}

// WithNotifyResolver sets the resolver a target named by hostname is looked up
// through at send time. nil (the default) means net.DefaultResolver; production
// passes dnsaur's own forwarder — see Lookup.
func WithNotifyResolver(res Lookup) NotifyOption {
	return func(n *Notifier) { n.sender = newUDPSender(res) }
}

// WithNotifySender replaces how a NOTIFY is actually sent.
func WithNotifySender(s Sender) NotifyOption {
	return func(n *Notifier) { n.sender = s }
}

// ReplicaTargets supplies additional signed NOTIFY targets for primary zones. A
// registry error must preserve queued replica deliveries.
type ReplicaTargets func(ctx context.Context) ([]NotifyTarget, error)

// WithReplicaTargets installs that clause. Production passes it on a main;
// without it a zone tells exactly what its notify_to names.
func WithReplicaTargets(f ReplicaTargets) NotifyOption {
	return func(n *Notifier) { n.replicaTargets = f }
}

// NewNotifier returns a Notifier that reads zones from zs, tracks delivery
// in ns, and resolves per-target signing keys through keys.
func NewNotifier(zs store.ZoneStore, ns store.NotifyStore, keys TSIGKeys, opts ...NotifyOption) *Notifier {
	n := &Notifier{
		zs:     zs,
		ns:     ns,
		keys:   keys,
		now:    time.Now,
		sender: newUDPSender(nil),
		wake:   make(chan struct{}, 1),
	}
	for _, opt := range opts {
		opt(n)
	}
	return n
}

// Run drives the pass until ctx is cancelled, starting with one pass
// immediately — Refresher.Run's shape, and for the same reason: the first
// thing this owes is whatever changed while the process was not running.
func (n *Notifier) Run(ctx context.Context) {
	t := time.NewTicker(notifyTick)
	defer t.Stop()
	n.pass(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			n.pass(ctx)
		case <-n.wake:
			n.pass(ctx)
		}
	}
}

func (n *Notifier) pass(ctx context.Context) {
	if err := n.Pass(ctx); err != nil {
		if ctx.Err() != nil {
			// Shutting down. The pass failing because the process is going
			// away is not a fault to report as one.
			return
		}
		slog.Error("notify pass failed", "err", err)
	}
}

// Wake asks for a pass now rather than at the next tick.
func (n *Notifier) Wake() {
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

// Pass reconciles NOTIFY targets and sends due notifications. Re-read changed rows
// before sending so new targets have a persisted queue entry.
func (n *Notifier) Pass(ctx context.Context) error {
	all, err := n.zs.Zones(ctx)
	if err != nil {
		return err
	}
	nowMs := n.now().UnixMilli()
	// Once for the pass: the registered replicas are the same set for every
	// zone, and asking per zone would read the registry sixteen times to get
	// sixteen identical answers.
	var replicas []NotifyTarget
	if n.replicaTargets != nil {
		var err error
		if replicas, err = n.replicaTargets(ctx); err != nil {
			// Before the queue is read and long before anything is written:
			// see ReplicaTargets for why this may not become an empty list.
			return fmt.Errorf("reading the registered replicas: %w", err)
		}
	}

	// One query, before anything is written: what every zone's rows are now.
	rowsByZone, err := n.rowsByZone(ctx)
	if err != nil {
		return err
	}

	parsed := make(map[int64][]NotifyTarget, len(all))
	reconciled := false
	for _, z := range all {
		// A disabled zone tells nobody, for the mirror of the reason refresh.go
		// skips one: it answers nothing (Zone.Serving), so this server would REFUSE
		// the transfer its own NOTIFY had just invited.
		if !z.Enabled {
			continue
		}
		if !(&Zone{Zone: z}).Serving(nowMs) {
			continue
		}
		targets, err := ParseNotifyTo(z.NotifyTo)
		if err != nil {
			// Fails closed, and loudly enough to fix: an unparseable stored value
			// notifies nobody.
			slog.Warn("zone notify_to will not parse; notifying nobody",
				"zone", z.Name, "err", err)
			continue
		}
		// Before rowsMatch and reconcile, so a replica's target gets a
		// zone_notifies row like any other — tracked, backed off, and pruned
		// on the pass after the operator forgets the replica.
		targets = withReplicaTargets(targets, z, replicas)
		if rowsMatch(rowsByZone[z.ID], targets) {
			// Nothing to insert and nothing to delete: the overwhelmingly
			// common case, and the one that must not cost a transaction.
			parsed[z.ID] = targets
			continue
		}
		if err := n.reconcile(ctx, z, targets, nowMs); err != nil {
			slog.Warn("reconciling notify targets failed", "zone", z.Name, "err", err)
			continue
		}
		reconciled = true
		parsed[z.ID] = targets
	}

	// Re-read only when a row was actually written; see this function's own
	// comment for why sending against the earlier snapshot would not do.
	if reconciled {
		if rowsByZone, err = n.rowsByZone(ctx); err != nil {
			return err
		}
	}
	// Limit concurrent deliveries so slow targets cannot block all other peers.
	g := new(errgroup.Group)
	g.SetLimit(notifySendConcurrency)
	for _, z := range all {
		seen := make(map[string]bool, len(parsed[z.ID]))
		for _, t := range parsed[z.ID] {
			addr := t.Addr()
			if seen[addr] {
				continue
			}
			seen[addr] = true
			row, ok := rowsByZone[z.ID][addr]
			if !ok {
				// Reconcile just created it, so this means a concurrent delete.
				continue
			}
			g.Go(func() error {
				n.maybeSend(ctx, z, t, row, nowMs)
				return nil
			})
		}
	}
	// maybeSend reports every outcome against its own row and returns
	// nothing, so there is no error to collect here — only the wait, which
	// is what keeps Pass meaning "the pass is over" for Wake and for Run.
	_ = g.Wait()
	return nil
}

// withReplicaTargets appends the registered replicas to a primary zone's own
// targets.
func withReplicaTargets(targets []NotifyTarget, z store.Zone, replicas []NotifyTarget) []NotifyTarget {
	if !strings.EqualFold(z.Type, "primary") {
		return targets
	}
	return append(targets, replicas...)
}

// rowsMatch reports whether the rows a zone already has are exactly the ones its
// targets call for, in which case Reconcile would be a transaction that wrote
// nothing.
func rowsMatch(have map[string]store.ZoneNotify, targets []NotifyTarget) bool {
	want := make(map[string]bool, len(targets))
	for _, t := range targets {
		addr := t.Addr()
		if want[addr] {
			continue
		}
		want[addr] = true
		if _, ok := have[addr]; !ok {
			return false
		}
	}
	// Every wanted target has a row; the only remaining difference is a row
	// with no target, which is a delete Reconcile has to make.
	return len(want) == len(have)
}

// reconcile makes zone_notifies match z's current notify_to exactly.
func (n *Notifier) reconcile(ctx context.Context, z store.Zone, targets []NotifyTarget, nowMs int64) error {
	addrs := make([]string, len(targets))
	for i, t := range targets {
		addrs[i] = t.Addr()
	}
	return n.ns.Reconcile(ctx, z.ID, addrs, nowMs)
}

// rowsByZone reads the whole queue in one query and groups it by zone and target
// address — the row identity NotifyTarget.Addr defines.
func (n *Notifier) rowsByZone(ctx context.Context) (map[int64]map[string]store.ZoneNotify, error) {
	all, err := n.ns.All(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[int64]map[string]store.ZoneNotify, len(all))
	for _, r := range all {
		m, ok := out[r.ZoneID]
		if !ok {
			m = map[string]store.ZoneNotify{}
			out[r.ZoneID] = m
		}
		m[r.Target] = r
	}
	return out, nil
}

// maybeSend checks whether one target is due and records the delivery outcome.
func (n *Notifier) maybeSend(ctx context.Context, z store.Zone, t NotifyTarget, row store.ZoneNotify, nowMs int64) {
	want := z.SOASerial
	if row.NotifiedAt != 0 && !SerialNewer(want, row.NotifiedSerial) {
		return // nothing to say
	}
	attempts := row.Attempts
	if row.PendingSerial != want {
		attempts = 0 // a new round
	}
	if attempts >= MaxNotifyAttempts {
		return // this round gave up
	}
	if nowMs < row.NextAttemptAt {
		return
	}

	key, err := n.lookupKey(ctx, t.Key)
	if err == nil {
		err = n.sender.Send(ctx, t, z.Name, key)
	}
	// Record the outcome even if shutdown cancels the caller after the send.
	writeCtx := context.WithoutCancel(ctx)

	switch {
	case err == nil:
		if nerr := n.ns.NoteDelivered(writeCtx, row.ID, want, nowMs); nerr != nil {
			slog.Warn("recording a delivered notify failed",
				"zone", z.Name, "target", t.Addr(), "err", nerr)
		}
	case errors.Is(err, ErrNotifyDelivered), errors.Is(err, ErrNotifyUnreachable):
		// RFC 1996 §3.6/§4.8: the round is over either way — one because the peer
		// answered (whatever its rcode), the other because nothing is there to
		// answer.
		slog.Warn("notify send failed", "zone", z.Name, "target", t.Addr(), "err", err)
		if nerr := n.ns.NoteAttempt(writeCtx, row.ID, want, MaxNotifyAttempts, 0, err.Error()); nerr != nil {
			slog.Warn("recording a failed notify attempt failed",
				"zone", z.Name, "target", t.Addr(), "err", nerr)
		}
	default:
		slog.Warn("notify send failed", "zone", z.Name, "target", t.Addr(), "err", err)
		if nerr := n.ns.NoteAttempt(writeCtx, row.ID, want, attempts+1,
			nowMs+backoffFor(attempts).Milliseconds(), err.Error()); nerr != nil {
			slog.Warn("recording a failed notify attempt failed",
				"zone", z.Name, "target", t.Addr(), "err", nerr)
		}
	}
}

// lookupKey resolves a target's TSIG key by name, or returns (nil, nil) for an
// unsigned target.
func (n *Notifier) lookupKey(ctx context.Context, name string) (*store.TSIGKey, error) {
	if name == "" {
		return nil, nil
	}
	// Mirrors Transferrer.zoneKey's guard: a nil key store is a wiring bug,
	// and failing this one attempt is the answer to it, not a panic inside
	// Run's goroutine.
	if n.keys == nil {
		return nil, fmt.Errorf("notify target names TSIG key %q but no key store is attached", name)
	}
	k, found, err := n.keys.ByName(ctx, name)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("TSIG key %q not found", name)
	}
	return &k, nil
}

// backoffFor returns the delay before the next attempt within a round, given how
// many attempts it has already had.
func backoffFor(attempts int) time.Duration {
	return notifyBaseBackoff * time.Duration(1<<attempts)
}
