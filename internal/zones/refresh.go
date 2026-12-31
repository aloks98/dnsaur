package zones

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
)

// Schedule refreshes for zones that pull data from a master.

const (
	// refreshTick is how often the scheduler asks which zones are due.
	refreshTick = 30 * time.Second

	// minInterval bounds how frequently a peer's SOA can trigger new connections.
	minInterval = 60 * time.Second

	// startupSpread bounds the delay given to a zone that fell due while this
	// process was not running. See firstAttempt.
	startupSpread = 60 * time.Second

	// failureLogEvery is how often a zone that keeps failing is allowed to say so
	// above debug level.
	failureLogEvery = time.Hour
)

// Refresher schedules secondary AXFR and stub delegation lookups using each zone's
// SOA.
type Refresher struct {
	zs store.ZoneStore
	tr *Transferrer
	// sf fetches a stub's delegation.
	sf *StubFetcher

	// Inject the clock to test refresh deadlines without waiting.
	now func() time.Time
	// jitter spreads startup attempts over [0, d) and can be fixed in tests.
	jitter func(d time.Duration) time.Duration

	// mu guards zones and every field of the zoneState values in it.
	mu    sync.Mutex
	zones map[int64]*zoneState
}

// zoneState is what the scheduler remembers about one zone between passes.
type zoneState struct {
	// xfer serialises transfers *of this zone*.
	xfer chan struct{}

	// notBefore is the earliest, in unix ms, the next attempt may be made.
	notBefore int64

	lastAttempt int64
	fails       int
	lastErr     string

	// Suppress repeated failures and expiration logs. Warn once per zone about
	// clamped intervals and short expiries.
	lastFailLog       int64
	expiredLogged     bool
	clampLogged       bool
	shortExpiryLogged bool
}

// RefreshOption configures a Refresher at construction.
type RefreshOption func(*Refresher)

// WithRefreshNow replaces the clock the schedule is decided against.
func WithRefreshNow(now func() time.Time) RefreshOption {
	return func(r *Refresher) { r.now = now }
}

// WithJitter replaces the startup spread's source of randomness. It is called
// with the width of the spread and must return a delay within it.
func WithJitter(jitter func(d time.Duration) time.Duration) RefreshOption {
	return func(r *Refresher) { r.jitter = jitter }
}

// WithStubFetcher gives the scheduler the worker a stub zone is refreshed with.
func WithStubFetcher(sf *StubFetcher) RefreshOption {
	return func(r *Refresher) { r.sf = sf }
}

// NewRefresher returns a Refresher that reads its zones from zs and transfers
// them with tr.
func NewRefresher(zs store.ZoneStore, tr *Transferrer, opts ...RefreshOption) *Refresher {
	r := &Refresher{
		zs:     zs,
		tr:     tr,
		now:    time.Now,
		jitter: defaultJitter,
		zones:  map[int64]*zoneState{},
	}
	for _, opt := range opts {
		opt(r)
	}
	return r
}

// Transferrer returns the *Transferrer this Refresher schedules against — the same
// component a scheduled transfer takes st.xfer's lock around.
func (r *Refresher) Transferrer() *Transferrer { return r.tr }

// defaultJitter spreads uniformly over [0, d).
func defaultJitter(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	return rand.N(d) //nolint:gosec // spreading load, not generating a secret
}

// Run processes overdue zones immediately, then follows the schedule until
// cancellation.
func (r *Refresher) Run(ctx context.Context) {
	t := time.NewTicker(refreshTick)
	defer t.Stop()
	r.pass(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			r.pass(ctx)
		}
	}
}

func (r *Refresher) pass(ctx context.Context) {
	if err := r.RefreshDue(ctx); err != nil {
		if ctx.Err() != nil {
			// Shutting down. The pass failing because the process is going
			// away is not a fault to report as one.
			return
		}
		slog.Error("zone refresh pass failed", "err", err)
	}
}

// RefreshDue attempts each due zone once and waits for all attempts to finish.
func (r *Refresher) RefreshDue(ctx context.Context) error {
	all, err := r.zs.Zones(ctx)
	if err != nil {
		return err
	}
	nowMs := r.now().UnixMilli()
	var wg sync.WaitGroup
	for _, z := range all {
		if !pullsFromAMaster(z.Type) {
			continue
		}
		// Disabled zones serve no data and need no transfers.
		if !z.Enabled {
			continue
		}
		st := r.stateFor(z, nowMs)
		r.warnIfClamped(z, st)
		r.warnIfExpiryBeatsRefresh(z, st)
		if !r.due(z, nowMs, st) {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case st.xfer <- struct{}{}:
			default:
				slog.Debug("zone transfer still running, skipping this pass", "zone", z.Name)
				return
			}
			defer func() { <-st.xfer }()
			// Bound the whole transfer. A per-read timeout alone allows a slow peer
			// to hold the worker indefinitely.
			ctx, cancel := context.WithTimeout(ctx, dnssrv.TransferTimeout)
			defer cancel()
			// Read the zone again under the lock, exactly as Refresh does.
			fresh, err := r.zs.Zone(ctx, z.ID)
			if err != nil {
				if ctx.Err() == nil {
					slog.Warn("reading a zone before transferring it failed", "zone", z.Name, "err", err)
				}
				return
			}
			_, _ = r.transfer(ctx, fresh, st, scheduled)
		}()
	}
	wg.Wait()
	return nil
}

// Refresh transfers one zone now, whatever its schedule says.
func (r *Refresher) Refresh(ctx context.Context, zoneID int64) (TransferResult, error) {
	z, err := r.zs.Zone(ctx, zoneID)
	if err != nil {
		return TransferResult{}, err
	}
	st := r.stateFor(z, r.now().UnixMilli())
	// Waits, but not past its caller.
	select {
	case st.xfer <- struct{}{}:
	case <-ctx.Done():
		return TransferResult{}, fmt.Errorf("zone %q: waiting for the transfer already in flight: %w", z.Name, ctx.Err())
	}
	defer func() { <-st.xfer }()
	// Read again under the lock.
	if z, err = r.zs.Zone(ctx, zoneID); err != nil {
		return TransferResult{}, err
	}
	return r.transfer(ctx, z, st, forced)
}

// attempt says which of the two ways into this scheduler asked for the work,
// because they want different things of a primary that has not changed.
type attempt bool

const (
	// scheduled is the SOA's own refresh timer coming round: check the serial
	// first, and transfer only if it moved (Transferrer.Sync).
	scheduled attempt = false
	// forced is a person pressing Refresh, or a NOTIFY that has already probed
	// and found the primary ahead: fetch the zone, whatever the serial says.
	forced attempt = true
)

// pull runs the one attempt z's type calls for: a secondary's AXFR, or a stub's two
// ordinary queries.
func (r *Refresher) pull(ctx context.Context, z store.Zone, how attempt) (TransferResult, error) {
	if !isStub(z) {
		if how == forced {
			return r.tr.Transfer(ctx, z)
		}
		return r.tr.Sync(ctx, z)
	}
	// A stub is not given the same treatment, and the asymmetry is the point.
	if r.sf == nil {
		// Recorded as a failed attempt rather than skipped, so it lands in
		// last_error where somebody asking why the zone is not routing will find it.
		return TransferResult{}, fmt.Errorf("zone %q is a stub and this scheduler was built with no stub fetcher", z.Name)
	}
	res, err := r.sf.Fetch(ctx, z)
	if err != nil {
		return TransferResult{}, err
	}
	return TransferResult{
		Primary:     res.Master,
		Serial:      res.Serial,
		Records:     res.Records,
		RefreshedAt: res.RefreshedAt,
	}, nil
}

// transfer runs one attempt and records what it did.
func (r *Refresher) transfer(ctx context.Context, z store.Zone, st *zoneState, how attempt) (TransferResult, error) {
	res, err := r.pull(ctx, z, how)
	nowMs := r.now().UnixMilli()
	if err != nil {
		// Cancelled, not timed out.
		if ctx.Err() != nil && !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			// The attempt was cut short by shutdown, not by the primary.
			slog.Debug("zone transfer abandoned by shutdown", "zone", z.Name, "err", err)
			return TransferResult{}, err
		}
		r.noteFailure(ctx, z, st, nowMs, err)
		return TransferResult{}, err
	}
	r.noteSuccess(ctx, z, st, nowMs, res)
	return res, nil
}

// recordAttempt persists how an attempt went: errText is "" for a success.
func (r *Refresher) recordAttempt(ctx context.Context, z store.Zone, at int64, errText string) {
	if err := r.zs.NoteTransferAttempt(context.WithoutCancel(ctx), z.ID, at, errText); err != nil {
		slog.Warn("recording a zone transfer attempt failed", "zone", z.Name, "err", err)
	}
}

// due reports whether z may be transferred now.
func (r *Refresher) due(z store.Zone, nowMs int64, st *zoneState) bool {
	r.mu.Lock()
	notBefore := st.notBefore
	r.mu.Unlock()
	if nowMs < notBefore {
		return false
	}
	if z.RefreshedAt == 0 {
		// Never transferred: the zone is answering SERVFAIL to everything
		// (Zone.Serving) and has been since it was created.
		return true
	}
	return nowMs >= z.RefreshedAt+refreshIntervalMs(z)
}

// stateFor assigns overdue zones a startup delay on first sight.
func (r *Refresher) stateFor(z store.Zone, nowMs int64) *zoneState {
	r.mu.Lock()
	defer r.mu.Unlock()
	if st, ok := r.zones[z.ID]; ok {
		return st
	}
	st := &zoneState{xfer: make(chan struct{}, 1), notBefore: r.firstAttempt(z, nowMs)}
	r.zones[z.ID] = st
	return st
}

// firstAttempt decides when a zone this process has not seen before may be
// transferred.
func (r *Refresher) firstAttempt(z store.Zone, nowMs int64) int64 {
	// The answering rule and the scheduling rule are the same rule, so it is
	// asked once, of the function that owns it.
	if !(&Zone{Zone: z}).Serving(nowMs) {
		return 0
	}
	// Stubs keep their last usable delegation across refresh failures.
	if isStub(z) && z.RefreshedAt == 0 {
		return 0
	}
	if nowMs < z.RefreshedAt+refreshIntervalMs(z) {
		// Not overdue at all — the ordinary schedule already says when, and a
		// spread on top of it would only ever delay it further.
		return 0
	}
	spread := startupSpread
	if z.ExpiresAt != 0 {
		if left := time.Duration(z.ExpiresAt-nowMs) * time.Millisecond; left < spread {
			spread = left
		}
	}
	if spread <= 0 {
		return 0
	}
	return nowMs + r.jitter(spread).Milliseconds()
}

// noteSuccess records a completed transfer.
func (r *Refresher) noteSuccess(ctx context.Context, z store.Zone, st *zoneState, nowMs int64, res TransferResult) {
	r.recordAttempt(ctx, z, nowMs, "")
	r.mu.Lock()
	fails := st.fails
	st.fails = 0
	st.lastErr = ""
	st.lastAttempt = nowMs
	st.notBefore = 0
	st.expiredLogged = false
	r.mu.Unlock()

	// Only log a record count when records were installed.
	switch {
	case fails > 0 && res.Unchanged:
		// Report recovery even when the primary has no new records.
		slog.Info("zone transfer recovered: the primary answered and the zone is already current",
			"zone", z.Name, "primary", res.Primary.String(), "serial", res.Serial,
			"failed_attempts", fails)
	case fails > 0:
		slog.Info("zone transfer recovered",
			"zone", z.Name, "primary", res.Primary.String(), "serial", res.Serial,
			"records", res.Records, "failed_attempts", fails)
	case res.Unchanged:
		slog.Debug("zone checked and already current",
			"zone", z.Name, "primary", res.Primary.String(), "serial", res.Serial)
	default:
		slog.Debug("zone transferred",
			"zone", z.Name, "primary", res.Primary.String(), "serial", res.Serial, "records", res.Records)
	}
}

// noteFailure records a failed attempt and schedules the retry.
func (r *Refresher) noteFailure(ctx context.Context, z store.Zone, st *zoneState, nowMs int64, err error) {
	// Persisted as well as remembered.
	r.recordAttempt(ctx, z, nowMs, err.Error())
	r.mu.Lock()
	st.fails++
	st.lastErr = err.Error()
	st.lastAttempt = nowMs
	retry := intervalMs(z.SOARetry)
	st.notBefore = nowMs + retry
	fails := st.fails
	loud := fails == 1 || nowMs-st.lastFailLog >= failureLogEvery.Milliseconds()
	if loud {
		st.lastFailLog = nowMs
	}
	// Check the last successful transfer's expiry after a failed refresh.
	expired := isSecondary(z) && z.RefreshedAt != 0 && z.ExpiresAt != 0 && nowMs >= z.ExpiresAt
	announceExpiry := expired && !st.expiredLogged
	if announceExpiry {
		st.expiredLogged = true
	}
	r.mu.Unlock()

	if announceExpiry {
		slog.Error("secondary zone expired and has stopped answering",
			"zone", z.Name, "expired_at", time.UnixMilli(z.ExpiresAt).UTC(),
			"failed_attempts", fails, "err", err)
	}
	switch {
	case loud && !announceExpiry:
		slog.Warn("zone transfer failed",
			"zone", z.Name, "failed_attempts", fails,
			// Format durations explicitly because JSON logging otherwise emits
			// nanoseconds.
			"retry_in", (time.Duration(retry) * time.Millisecond).String(), "err", err)
	default:
		slog.Debug("zone transfer failed",
			"zone", z.Name, "failed_attempts", fails,
			"retry_in", (time.Duration(retry) * time.Millisecond).String(), "err", err)
	}
}

// warnIfClamped tells an operator, once per zone, that this server will not poll as
// fast as the zone's SOA asks.
func (r *Refresher) warnIfClamped(z store.Zone, st *zoneState) {
	if int64(z.SOARefresh)*1000 >= minInterval.Milliseconds() && int64(z.SOARetry)*1000 >= minInterval.Milliseconds() {
		return
	}
	r.mu.Lock()
	first := !st.clampLogged
	st.clampLogged = true
	r.mu.Unlock()
	if !first {
		return
	}
	// In seconds, because the two values it is there to be compared against are
	// seconds: an SOA's own units.
	slog.Warn("zone's SOA asks to be polled faster than this server will poll",
		"zone", z.Name, "soa_refresh", z.SOARefresh, "soa_retry", z.SOARetry,
		"floor_seconds", int64(minInterval.Seconds()))
}

// warnIfExpiryBeatsRefresh tells an operator, once per zone, that this server will
// poll ahead of the schedule their SOA published — and why.
func (r *Refresher) warnIfExpiryBeatsRefresh(z store.Zone, st *zoneState) {
	if !expiryBeatsRefresh(z) {
		return
	}
	r.mu.Lock()
	first := !st.shortExpiryLogged
	st.shortExpiryLogged = true
	r.mu.Unlock()
	if !first {
		return
	}
	slog.Warn("zone's SOA expires sooner than it asks to be refreshed; polling at half the expiry instead",
		"zone", z.Name, "soa_refresh", z.SOARefresh, "soa_expire", z.SOAExpire,
		"polling_seconds", refreshIntervalMs(z)/1000)
}

// Status reports what the scheduler knows about one zone's transfers, or false if it
// has not seen that zone yet.
func (r *Refresher) Status(zoneID int64) (RefreshStatus, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	st, ok := r.zones[zoneID]
	if !ok {
		return RefreshStatus{}, false
	}
	s := RefreshStatus{Failures: st.fails, LastError: st.lastErr}
	if st.notBefore > 0 {
		s.NotBefore = time.UnixMilli(st.notBefore)
	}
	if st.lastAttempt > 0 {
		s.LastAttempt = time.UnixMilli(st.lastAttempt)
	}
	return s, true
}

// RefreshStatus is one zone's scheduling state.
type RefreshStatus struct {
	// NotBefore is the earliest the scheduler will attempt this zone again.
	NotBefore time.Time
	// LastAttempt is when this process last tried, successfully or not.
	LastAttempt time.Time
	// Failures counts consecutive failed attempts; a success resets it.
	Failures int
	// LastError is the most recent failure's message, cleared by a success.
	LastError string
}

// refreshIntervalMs is how long after a successful attempt the next one is due: the
// SOA's refresh, or half its expire when that is sooner.
func refreshIntervalMs(z store.Zone) int64 {
	if expiryBeatsRefresh(z) {
		return intervalMs(z.SOAExpire / 2)
	}
	return intervalMs(z.SOARefresh)
}

// expiryBeatsRefresh reports whether z's SOA would take it off the air before
// the schedule came back to it. See refreshIntervalMs.
func expiryBeatsRefresh(z store.Zone) bool {
	return isSecondary(z) && z.SOAExpire > 0 && intervalMs(z.SOAExpire/2) < intervalMs(z.SOARefresh)
}

// intervalMs converts an SOA timer in seconds to the milliseconds the
// scheduler waits, with minInterval as a floor. See minInterval.
func intervalMs(seconds uint32) int64 {
	ms := int64(seconds) * 1000
	if floor := minInterval.Milliseconds(); ms < floor {
		return floor
	}
	return ms
}

// isSecondary reports whether z holds another server's zone on loan. It is
// the one type that expires: see noteFailure.
func isSecondary(z store.Zone) bool { return strings.EqualFold(z.Type, "secondary") }

// isStub reports whether z names where to send its suffix's queries by
// fetching a delegation rather than by holding data.
func isStub(z store.Zone) bool { return strings.EqualFold(z.Type, "stub") }

// pullsFromAMaster reports whether a zone of this type is one this scheduler
// refreshes.
func pullsFromAMaster(zoneType string) bool {
	switch strings.ToLower(zoneType) {
	case "secondary", "stub":
		return true
	}
	return false
}
