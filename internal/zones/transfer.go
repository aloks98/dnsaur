package zones

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"reflect"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Fetch the complete zone over AXFR before replacing the served copy.

// TSIGKeys provides read-only access by zone key ID for signing and
// by key name for signature generation and verification.
type TSIGKeys interface {
	Get(ctx context.Context, id int64) (store.TSIGKey, bool, error)
	ByName(ctx context.Context, name string) (store.TSIGKey, bool, error)
}

const (
	// transferDialTimeout bounds reaching a primary.
	transferDialTimeout = 5 * time.Second
	// transferReadTimeout bounds each individual read, not the transfer.
	transferReadTimeout = 30 * time.Second
	// tsigFudge is the time window, in seconds, the request allows between
	// the two clocks (RFC 8945 §5.2.3). 300 is the usual default and miekg's.
	tsigFudge = 300
	// DefaultMaxTransferRecords bounds how much a primary can make this process
	// allocate before the transfer is abandoned.
	DefaultMaxTransferRecords = 100_000
)

// Transferrer pulls secondary zones from their primaries and installs them.
type Transferrer struct {
	zs   store.ZoneStore
	keys TSIGKeys
	tsig dns.TsigProvider
	// res resolves primaries named by hostname. nil means
	// net.DefaultResolver — see Lookup and ParsePrimaries.
	res Lookup
	// now is the clock the refreshed_at and expires_at stamps come from, injected
	// for the same reason Resolver's is: crossing a zone's expiry is a decision a
	// test has to be able to drive rather than wait for.
	now func() time.Time
	// reload republishes the resolver's snapshot after an install.
	reload     func(context.Context) error
	maxRecords int
	// notifyWake, when set, is called after every zone this Transferrer
	// installs. See WithNotifyWake.
	notifyWake func()
}

// TransferOption configures a Transferrer at construction.
type TransferOption func(*Transferrer)

// WithTransferNow replaces the clock refreshed_at and expires_at are stamped
// from. See Transferrer.now for why this does not reach TSIG.
func WithTransferNow(now func() time.Time) TransferOption {
	return func(t *Transferrer) { t.now = now }
}

// WithTransferResolver sets the resolver primaries named by hostname are
// looked up through. nil (the default) means net.DefaultResolver; production
// passes dnsaur's own forwarder — see Lookup.
func WithTransferResolver(res Lookup) TransferOption {
	return func(t *Transferrer) { t.res = res }
}

// WithReload gives the Transferrer the callback that republishes the served snapshot
// — Resolver.Reload in production.
func WithReload(reload func(context.Context) error) TransferOption {
	return func(t *Transferrer) { t.reload = reload }
}

// WithMaxRecords bounds how many RRs a single transfer may carry. Zero or
// negative restores DefaultMaxTransferRecords.
func WithMaxRecords(n int) TransferOption {
	return func(t *Transferrer) {
		if n <= 0 {
			n = DefaultMaxTransferRecords
		}
		t.maxRecords = n
	}
}

// WithNotifyWake gives the Transferrer a callback to invoke after every zone it
// installs — Notifier.Wake in production.
func WithNotifyWake(wake func()) TransferOption {
	return func(t *Transferrer) { t.notifyWake = wake }
}

// NewTransferrer returns a Transferrer that installs into zs and signs with
// the keys in keys. keys may be nil, in which case a zone naming a TSIG key
// fails rather than transferring unsigned.
func NewTransferrer(zs store.ZoneStore, keys TSIGKeys, opts ...TransferOption) *Transferrer {
	if !usableKeys(keys) {
		keys = nil
	}
	t := &Transferrer{
		zs:         zs,
		keys:       keys,
		now:        time.Now,
		maxRecords: DefaultMaxTransferRecords,
	}
	// The provider that verifies inbound signatures is the one that generates
	// outbound ones — same keys, same algorithm check, same store read on every
	// message.
	if keys != nil {
		t.tsig = dnssrv.NewTSIGProvider(keys)
	}
	for _, opt := range opts {
		opt(t)
	}
	return t
}

// usableKeys reports whether keys is a lookup that can actually be called.
func usableKeys(keys TSIGKeys) bool {
	if keys == nil {
		return false
	}
	switch v := reflect.ValueOf(keys); v.Kind() {
	case reflect.Pointer, reflect.Interface, reflect.Map, reflect.Slice, reflect.Func:
		return !v.IsNil()
	default:
		return true
	}
}

// TransferResult describes one completed transfer.
type TransferResult struct {
	// Primary is the address that answered — not the whole list, the one.
	Primary netip.AddrPort
	// Serial is the primary's, adopted verbatim.
	Serial uint32
	// Records is how many rows the zone holds after the install.
	Records int
	// RefreshedAt and ExpiresAt are the stamps written to the zone row, in
	// unix milliseconds — the two values Zone.Serving reads.
	RefreshedAt int64
	ExpiresAt   int64
	// Unchanged is true when the primary's serial said there was nothing to fetch,
	// so the two stamps above moved and nothing else did.
	Unchanged bool
}

// Sync probes the primary's SOA before transferring. An unchanged serial refreshes
// the existing copy without downloading it again.
func (t *Transferrer) Sync(ctx context.Context, z store.Zone) (TransferResult, error) {
	if !strings.EqualFold(z.Type, "secondary") || z.RefreshedAt == 0 {
		return t.Transfer(ctx, z)
	}
	remote, from, err := t.ProbeSerial(ctx, z)
	if err != nil {
		slog.Debug("the SOA probe before a scheduled transfer failed, transferring anyway",
			"zone", z.Name, "err", err)
		return t.Transfer(ctx, z)
	}
	if SerialNewer(remote, z.SOASerial) {
		slog.Debug("the primary is ahead, transferring",
			"zone", z.Name, "ours", z.SOASerial, "theirs", remote, "primary", from)
		return t.Transfer(ctx, z)
	}
	return t.markChecked(ctx, z, from)
}

// markChecked writes the two stamps a successful check earns, for a zone whose
// primary confirmed it is already current.
func (t *Transferrer) markChecked(ctx context.Context, z store.Zone, ap netip.AddrPort) (TransferResult, error) {
	// The write must not be abandoned because whoever asked for the attempt
	// went away: everything cancellable has already happened. install's own
	// context is stripped for the same reason.
	ctx = context.WithoutCancel(ctx)
	// Re-read for the reason install re-reads.
	current, err := t.zs.Zone(ctx, z.ID)
	if err != nil {
		return TransferResult{}, fmt.Errorf("re-reading zone %q after its SOA probe: %w", z.Name, err)
	}
	if !strings.EqualFold(current.Type, "secondary") {
		return TransferResult{}, fmt.Errorf("zone %q became type %q while its SOA was being probed", current.Name, current.Type)
	}
	nowMs := t.now().UnixMilli()
	current.RefreshedAt = nowMs
	// The same arithmetic install uses, from the same field, so "checked" and
	// "transferred" cannot drift into two different expiries.
	current.ExpiresAt = nowMs + int64(current.SOAExpire)*1000
	if err := t.zs.NoteRefreshed(ctx, current.ID, current.RefreshedAt, current.ExpiresAt); err != nil {
		return TransferResult{}, fmt.Errorf("stamping zone %q after its SOA probe: %w", current.Name, err)
	}
	// The stamps are what let the zone answer (Zone.Serving), and the answering path
	// reads a snapshot rather than the row.
	if t.reload != nil {
		if err := t.reload(ctx); err != nil {
			slog.Error("zone reload after an SOA probe failed",
				"zone", current.Name, "primary", ap.String(), "err", err)
		}
	}
	return TransferResult{
		Primary:     ap,
		Serial:      current.SOASerial,
		RefreshedAt: current.RefreshedAt,
		ExpiresAt:   current.ExpiresAt,
		Unchanged:   true,
	}, nil
}

// Transfer fetches z from its primaries and installs what arrives.
func (t *Transferrer) Transfer(ctx context.Context, z store.Zone) (TransferResult, error) {
	// Only a secondary holds someone else's data.
	if !strings.EqualFold(z.Type, "secondary") {
		return TransferResult{}, fmt.Errorf("zone %q is type %q: only a secondary is transferred from anywhere", z.Name, z.Type)
	}

	// Resolved now rather than at write time, so a primary named by hostname
	// follows its address (see ParsePrimaries).
	primaries, err := ParsePrimaries(ctx, t.res, z.Primaries)
	if err != nil {
		return TransferResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}

	key, err := t.zoneKey(ctx, z)
	if err != nil {
		return TransferResult{}, err
	}

	var failures []error
	for _, ap := range primaries {
		// Checked before each attempt rather than only inside the dial, so a
		// cancellation reports itself as one instead of as "every primary
		// failed" with a list of confusing i/o errors.
		if err := ctx.Err(); err != nil {
			return TransferResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
		}
		rrs, err := t.fetch(ctx, z.Name, ap, key)
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", ap, err))
			continue
		}
		recs, soa, err := t.build(z, rrs)
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", ap, err))
			continue
		}
		res, err := t.install(ctx, z, ap, recs, soa)
		if err != nil {
			return TransferResult{}, fmt.Errorf("zone %q from %s: %w", z.Name, ap, err)
		}
		return res, nil
	}
	if err := ctx.Err(); err != nil {
		return TransferResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}
	return TransferResult{}, fmt.Errorf("zone %q: every primary failed: %w", z.Name, errors.Join(failures...))
}

// zoneKey resolves the zone's tsig_key_id to the key to sign with, or nil
// when the zone names none.
func (t *Transferrer) zoneKey(ctx context.Context, z store.Zone) (*store.TSIGKey, error) {
	return zoneTSIGKey(ctx, t.keys, z)
}

// zoneTSIGKey resolves z's tsig_key_id against keys, or returns nil when the zone
// names none. keys may be nil, which a zone naming a key treats as a failure rather
// than as permission to send unsigned.
func zoneTSIGKey(ctx context.Context, keys TSIGKeys, z store.Zone) (*store.TSIGKey, error) {
	if z.TSIGKeyID == 0 {
		return nil, nil
	}
	if keys == nil {
		return nil, fmt.Errorf("zone %q names tsig key %d but no key store is attached", z.Name, z.TSIGKeyID)
	}
	k, ok, err := keys.Get(ctx, z.TSIGKeyID)
	if err != nil {
		return nil, fmt.Errorf("zone %q: reading tsig key %d: %w", z.Name, z.TSIGKeyID, err)
	}
	if !ok {
		// "requests" rather than "the transfer": this is reached by a stub fetch as
		// well, and a stub makes ordinary queries and never transfers anything.
		return nil, fmt.Errorf("zone %q names tsig key %d, which no longer exists: its requests cannot be signed", z.Name, z.TSIGKeyID)
	}
	return &k, nil
}

// signedExchange sends m to ap and returns the reply, signed under key when there is
// one.
func signedExchange(ctx context.Context, network string, tsig dns.TsigProvider, ap netip.AddrPort, m *dns.Msg, key *store.TSIGKey) (*dns.Msg, error) {
	c := &dns.Client{Net: network}
	if key != nil {
		// Signed under the key's own name and algorithm, which is what the
		// peer looks the secret up by (RFC 8945 §4.2).
		c.TsigProvider = tsig
		m.SetTsig(dns.CanonicalName(key.Name), dns.CanonicalName(key.Algorithm), tsigFudge, time.Now().Unix())
	}
	reply, _, err := c.ExchangeContext(ctx, m, ap.String())
	if err != nil {
		return nil, err
	}
	// A signed transfer request requires a signed response (RFC 8945 §5.4).
	if key != nil && reply.IsTsig() == nil {
		return nil, errors.New("signed request got an unsigned reply")
	}
	return reply, nil
}

// fetch runs one AXFR against one primary and returns the RRs it sent, in
// order, the delimiting SOAs included.
func (t *Transferrer) fetch(ctx context.Context, zoneName string, ap netip.AddrPort, key *store.TSIGKey) ([]dns.RR, error) {
	q := new(dns.Msg)
	q.SetAxfr(dns.Fqdn(zoneName))

	tr := &dns.Transfer{ReadTimeout: transferReadTimeout, WriteTimeout: transferReadTimeout}
	if key != nil {
		tr.TsigProvider = t.tsig
		// Signed under the key's own name and algorithm, which is what the primary
		// looks the secret up by (RFC 8945 §4.2).
		q.SetTsig(dns.CanonicalName(key.Name), dns.CanonicalName(key.Algorithm), tsigFudge, time.Now().Unix())
	}

	// The connection is dialled here rather than left to Transfer.In so the
	// context reaches it: In takes none, and a transfer that cannot be
	// cancelled while it is connecting is one a shutdown has to wait out.
	// AXFR is TCP-only (RFC 5936 §2.2), so there is no UDP attempt to fall
	// back from.
	d := net.Dialer{Timeout: transferDialTimeout}
	conn, err := d.DialContext(ctx, "tcp", ap.String())
	if err != nil {
		return nil, err
	}
	tr.Conn = &dns.Conn{Conn: conn}

	env, err := tr.In(q, ap.String())
	if err != nil {
		_ = tr.Close()
		return nil, err
	}

	// In hands the read loop to a goroutine that writes envelopes to an unbuffered
	// channel and only finishes once it has closed that channel.
	stop := make(chan struct{})
	defer func() {
		close(stop)
		_ = tr.Close()
		for range env { //nolint:revive // draining, deliberately
		}
	}()
	// The context's reach into the read loop. Closing the connection is the
	// only lever there is — In exposes no cancellation of its own.
	go func() {
		select {
		case <-ctx.Done():
			_ = tr.Close()
		case <-stop:
		}
	}()

	var rrs []dns.RR
	for e := range env {
		if e.Error != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				// The read failed because we closed the socket out from under it.
				return nil, ctxErr
			}
			return nil, e.Error
		}
		if len(rrs)+len(e.RR) > t.maxRecords {
			return nil, fmt.Errorf("the zone exceeds the %d record limit a transfer will accept", t.maxRecords)
		}
		rrs = append(rrs, e.RR...)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(rrs) == 0 {
		return nil, errors.New("the primary sent no records at all")
	}
	return rrs, nil
}

// ProbeSerial asks z's primaries for the zone's current serial, and returns the
// first answer with the address that gave it.
func (t *Transferrer) ProbeSerial(ctx context.Context, z store.Zone) (uint32, netip.AddrPort, error) {
	primaries, err := ParsePrimaries(ctx, t.res, z.Primaries)
	if err != nil {
		return 0, netip.AddrPort{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}
	key, err := t.zoneKey(ctx, z)
	if err != nil {
		return 0, netip.AddrPort{}, err
	}

	var failures []error
	for _, ap := range primaries {
		if err := ctx.Err(); err != nil {
			return 0, netip.AddrPort{}, fmt.Errorf("zone %q: %w", z.Name, err)
		}
		serial, err := t.probeOne(ctx, z.Name, ap, key)
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", ap, err))
			continue
		}
		return serial, ap, nil
	}
	if err := ctx.Err(); err != nil {
		return 0, netip.AddrPort{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}
	return 0, netip.AddrPort{}, fmt.Errorf("zone %q: every primary failed: %w",
		z.Name, errors.Join(failures...))
}

// probeOne runs one SOA query against one primary.
func (t *Transferrer) probeOne(ctx context.Context, zoneName string, ap netip.AddrPort, key *store.TSIGKey) (uint32, error) {
	m := new(dns.Msg).SetQuestion(dns.Fqdn(zoneName), dns.TypeSOA)
	reply, err := signedExchange(ctx, "", t.tsig, ap, m, key)
	if err != nil {
		return 0, err
	}
	if reply.Rcode != dns.RcodeSuccess {
		return 0, fmt.Errorf("SOA probe answered %s", dns.RcodeToString[reply.Rcode])
	}
	for _, rr := range reply.Answer {
		soa, ok := rr.(*dns.SOA)
		if !ok {
			continue
		}
		// Reject an SOA for a different zone before installing the transfer.
		if !strings.EqualFold(dns.CanonicalName(soa.Hdr.Name), dns.CanonicalName(dns.Fqdn(zoneName))) {
			return 0, fmt.Errorf("SOA probe answered with the SOA of %q, not of %q", soa.Hdr.Name, zoneName)
		}
		return soa.Serial, nil
	}
	// A NOERROR with no SOA is a primary that answered the wrong question,
	// which is a failure of this probe rather than of the zone — reported so
	// the next primary is tried instead of the zone being called current.
	return 0, errors.New("SOA probe answered NOERROR with no SOA record")
}

// maxNamedProblems bounds how many per-record refusals one error repeats.
const maxNamedProblems = 10

// build converts the RRs received into the rows to store and returns the zone's SOA
// alongside them, or an error naming everything wrong with them.
func (t *Transferrer) build(z store.Zone, rrs []dns.RR) ([]store.ZoneRecord, *dns.SOA, error) {
	// dns.Transfer.In checks for the opening SOA and stops at the closing SOA.
	soa, ok := rrs[0].(*dns.SOA)
	if !ok {
		return nil, nil, fmt.Errorf("the transfer does not begin with an SOA but with %s", dns.Type(rrs[0].Header().Rrtype))
	}
	if !strings.EqualFold(dns.CanonicalName(soa.Hdr.Name), dns.CanonicalName(dns.Fqdn(z.Name))) {
		return nil, nil, fmt.Errorf("the transfer carries the SOA of %q, not of %q", soa.Hdr.Name, z.Name)
	}
	body := rrs[1:]
	if len(rrs) > 1 {
		last, ok := rrs[len(rrs)-1].(*dns.SOA)
		if !ok {
			return nil, nil, errors.New("the transfer does not end with the zone's SOA")
		}
		// RFC 5936 §2.2 asks for "the same SOA resource record" at both ends, and a
		// serial that moved between them is a primary that edited the zone
		// mid-stream — BIND aborts such a transfer rather than serving it.
		if last.Serial != soa.Serial {
			return nil, nil, fmt.Errorf(
				"the transfer opens at serial %d and closes at serial %d: the zone changed while it was being sent",
				soa.Serial, last.Serial)
		}
		body = rrs[1 : len(rrs)-1]
	}

	// RFC 2308 §5 makes a negative answer's TTL min(SOAMinimum, SOATTL), so a zero
	// here would make every NXDOMAIN this zone hands out uncacheable.
	if msg := soaTTLProblem(soa); msg != "" {
		return nil, nil, errors.New(msg)
	}
	if soa.Expire == 0 {
		return nil, nil, errors.New("the zone's SOA has an expire of 0: the transfer would expire the moment it landed and the zone would answer nothing (RFC 1034 §4.3.5)")
	}

	apex := dns.CanonicalName(dns.Fqdn(z.Name))
	recs := make([]store.ZoneRecord, 0, len(body))
	// Group by relative owner name before validating record sets.
	byName := make(map[string][]store.ZoneRecord, len(body))
	// named holds the first maxNamedProblems messages; problems counts all of them.
	var named []string
	problems := 0
	note := func(rr dns.RR, format string, args ...any) {
		problems++
		if len(named) < maxNamedProblems {
			named = append(named, fmt.Sprintf("%s %s: %s",
				rr.Header().Name, dns.Type(rr.Header().Rrtype), fmt.Sprintf(format, args...)))
		}
	}

	for _, rr := range body {
		switch rr.(type) {
		case *dns.OPT, *dns.TSIG:
			// Neither belongs in an answer section, and miekg puts both in Extra, so
			// this is unreachable through Transfer.In.
			continue
		}
		// RFC 5936 §2.2: an AXFR carries the zone, and a zone is one class.
		if rr.Header().Class != dns.ClassINET {
			note(rr, "class %s is not IN", dns.Class(rr.Header().Class))
			continue
		}
		// The zone has exactly one SOA and it is the delimiter.
		if _, isSOA := rr.(*dns.SOA); isSOA {
			note(rr, "a second SOA inside the transfer")
			continue
		}
		// Out of bailiwick.
		if !dns.IsSubDomain(apex, dns.CanonicalName(rr.Header().Name)) {
			note(rr, "the name is outside zone %q", z.Name)
			continue
		}

		name := RelRecordName(rr.Header().Name, z.Name)
		rec, err := BuildRecord(z, RecordWrite{
			Name:  rr.Header().Name,
			Type:  dns.Type(rr.Header().Rrtype).String(),
			TTL:   rr.Header().Ttl,
			RData: RDataOf(rr),
		}, byName[name], 0, false)
		if err != nil {
			note(rr, "%s", err.Error())
			continue
		}
		// Only records that passed accumulate, so a later record is never
		// judged against one that is not going to exist.
		recs = append(recs, rec)
		byName[name] = append(byName[name], rec)
	}

	if problems > 0 {
		suffix := ""
		if problems > len(named) {
			suffix = fmt.Sprintf(" (and %d more)", problems-len(named))
		}
		return nil, nil, fmt.Errorf("the primary sent %d record(s) this server would not accept from anyone: %s%s",
			problems, strings.Join(named, "; "), suffix)
	}

	// Require apex NS records before replacing the last good zone.
	hasApexNS := false
	for _, rec := range recs {
		if rec.Name == apexName && rec.Type == "NS" {
			hasApexNS = true
			break
		}
	}
	if !hasApexNS {
		return nil, nil, fmt.Errorf("the transfer carries no NS record at the apex of %q, so it is not a zone (RFC 1034 §4.2.1); installing it would leave this server denying every name beneath that apex", z.Name)
	}

	return recs, soa, nil
}

// install writes the received zone as one transaction and republishes it.
func (t *Transferrer) install(ctx context.Context, z store.Zone, ap netip.AddrPort, recs []store.ZoneRecord, soa *dns.SOA) (TransferResult, error) {
	// The write half must not be abandoned because whoever asked for the
	// transfer went away — same reasoning as the import's applyZoneFile, and
	// the same transaction underneath. Everything cancellable has already
	// happened; what is left is local.
	ctx = context.WithoutCancel(ctx)

	existing, err := t.zs.Records(ctx, z.ID)
	if err != nil {
		return TransferResult{}, fmt.Errorf("reading the zone's current records: %w", err)
	}
	// Diffed rather than deleted-and-re-added wholesale, through the same function
	// the import diff uses.
	diff := DiffRecords(z.Name, existing, recs)

	// The row this transfer writes back is the operator's *current* row with the new
	// SOA and stamps applied on top, not the copy the transfer started from.
	current, err := t.zs.Zone(ctx, z.ID)
	if err != nil {
		return TransferResult{}, fmt.Errorf("re-reading the zone before installing it: %w", err)
	}
	// Deleted or retyped while this transfer was running.
	if !strings.EqualFold(current.Type, "secondary") {
		return TransferResult{}, fmt.Errorf("zone %q became type %q while the transfer was running", current.Name, current.Type)
	}
	z = current

	// The primary's SOA becomes the zone's, serial included and unbumped.
	now := t.now()
	nowMs := now.UnixMilli()
	// Kept so the SOA fields can be compared before and after — see
	// contentChanged below.
	before := z
	z.SOANS = strings.TrimSuffix(soa.Ns, ".")
	z.SOAMbox = strings.TrimSuffix(soa.Mbox, ".")
	z.SOASerial = soa.Serial
	z.SOARefresh = soa.Refresh
	z.SOARetry = soa.Retry
	z.SOAExpire = soa.Expire
	z.SOAMinimum = soa.Minttl
	z.SOATTL = soa.Hdr.Ttl
	// The two stamps that let the zone answer.
	z.RefreshedAt = nowMs
	z.ExpiresAt = nowMs + int64(soa.Expire)*1000
	changed := contentChanged(before, z, diff)
	if changed {
		z.ModifiedAt = nowMs
	}

	if err := t.zs.ReplaceRecords(ctx, z, diff.DeleteIDs(), diff.Updates(), diff.Add); err != nil {
		return TransferResult{}, err
	}

	// A transfer that changed served data is an event, and this is the only place
	// that knows *what* changed — the diff is computed here and nothing downstream
	// carries it.
	if changed {
		slog.Info("zone transferred with changes",
			"zone", z.Name, "primary", ap.String(),
			"old_serial", before.SOASerial, "new_serial", z.SOASerial,
			"added", len(diff.Add), "removed", len(diff.Delete), "changed", len(diff.Change))
	}

	// The install committed, so a reload failure does not undo it and must not be
	// reported as a failed transfer — same reasoning as the API's reloadZones.
	if t.reload != nil {
		if err := t.reload(ctx); err != nil {
			slog.Error("zone reload after transfer failed", "zone", z.Name, "primary", ap.String(), "err", err)
		}
	}

	// The cascade: this zone's serial just moved, verbatim from its primary, so
	// anything this server in turn notifies may now be behind.
	if t.notifyWake != nil {
		t.notifyWake()
	}

	return TransferResult{
		Primary:     ap,
		Serial:      soa.Serial,
		Records:     len(recs),
		RefreshedAt: z.RefreshedAt,
		ExpiresAt:   z.ExpiresAt,
	}, nil
}

func contentChanged(before, after store.Zone, diff RecordDiff) bool {
	if len(diff.Add) > 0 || len(diff.Change) > 0 || len(diff.Delete) > 0 {
		return true
	}
	return before.SOASerial != after.SOASerial ||
		before.SOANS != after.SOANS ||
		before.SOAMbox != after.SOAMbox ||
		before.SOARefresh != after.SOARefresh ||
		before.SOARetry != after.SOARetry ||
		before.SOAExpire != after.SOAExpire ||
		before.SOAMinimum != after.SOAMinimum ||
		before.SOATTL != after.SOATTL
}
