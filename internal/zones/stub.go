package zones

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Stubs derive their forwarding targets from the master's NS records and glue.

// StubFetcher fetches a stub zone's delegation from its masters and installs
// it.
type StubFetcher struct {
	zs   store.ZoneStore
	keys TSIGKeys
	tsig dns.TsigProvider
	// res resolves both the masters named by hostname (ParsePrimaries) and
	// any *out-of-zone* nameserver. nil means net.DefaultResolver — see
	// Lookup.
	res Lookup
	// now is the clock refreshed_at is stamped from, injected for the same
	// reason Transferrer.now is — and, like it, deliberately not the clock a
	// TSIG request is signed with. See signedExchange.
	now func() time.Time
	// reload republishes the resolver's snapshot after an install.
	// See WithStubReload.
	reload func(context.Context) error
}

// StubOption configures a StubFetcher at construction.
type StubOption func(*StubFetcher)

// WithStubNow replaces the clock refreshed_at is stamped from.
func WithStubNow(now func() time.Time) StubOption {
	return func(f *StubFetcher) { f.now = now }
}

// WithStubResolver sets the resolver masters named by hostname, and
// out-of-zone nameservers, are looked up through. nil (the default) means
// net.DefaultResolver; production passes dnsaur's own forwarder — see Lookup.
func WithStubResolver(res Lookup) StubOption {
	return func(f *StubFetcher) { f.res = res }
}

// WithStubReload registers a callback to publish refreshed stub data.
func WithStubReload(reload func(context.Context) error) StubOption {
	return func(f *StubFetcher) { f.reload = reload }
}

// NewStubFetcher returns a StubFetcher that installs into zs and signs with
// the keys in keys. keys may be nil, in which case a zone naming a TSIG key
// fails rather than fetching unsigned.
func NewStubFetcher(zs store.ZoneStore, keys TSIGKeys, opts ...StubOption) *StubFetcher {
	if !usableKeys(keys) {
		keys = nil
	}
	f := &StubFetcher{zs: zs, keys: keys, now: time.Now}
	// The provider that verifies inbound signatures is the one that generates
	// outbound ones — see NewTransferrer for the whole reasoning.
	if keys != nil {
		f.tsig = dnssrv.NewTSIGProvider(keys)
	}
	for _, opt := range opts {
		opt(f)
	}
	return f
}

// StubResult describes one completed fetch.
type StubResult struct {
	// Master is the address that answered — not the whole list, the one.
	Master netip.AddrPort
	// Serial is the master's, adopted verbatim, the same way a transfer
	// adopts its primary's.
	Serial uint32
	// NS is how many nameservers the delegation names, installed or not usable.
	NS int
	// Upstreams is the dial addresses derived from the NS set, in the order
	// the routing table will try them.
	Upstreams []string
	// Records is how many rows the zone holds after the install: the delegation and
	// the addresses stored beside it.
	Records int
	// RefreshedAt is the stamp the install wrote, in unix milliseconds.
	RefreshedAt int64
}

// Fetch queries z's masters for the zone's SOA and NS records and installs what
// comes back.
func (f *StubFetcher) Fetch(ctx context.Context, z store.Zone) (StubResult, error) {
	// Checked before anything is contacted.
	if !strings.EqualFold(z.Type, "stub") {
		return StubResult{}, fmt.Errorf("zone %q is type %q: only a stub is fetched this way", z.Name, z.Type)
	}

	// Resolved now rather than at write time, so a master named by hostname follows
	// its address (see ParsePrimaries).
	masters, err := ParsePrimaries(ctx, f.res, z.Primaries)
	if err != nil {
		return StubResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}
	key, err := zoneTSIGKey(ctx, f.keys, z)
	if err != nil {
		return StubResult{}, err
	}

	var failures []error
	for _, ap := range masters {
		// Checked before each attempt rather than only inside the query, so a
		// cancellation reports itself as one instead of as "every master
		// failed" with a list of confusing i/o errors.
		if err := ctx.Err(); err != nil {
			return StubResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
		}
		soa, ns, extra, err := f.ask(ctx, z.Name, ap, key)
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", ap, err))
			continue
		}
		recs := f.nsRecords(ctx, z, ns, extra)
		res, err := f.install(ctx, z, ap, soa, recs, len(ns))
		if err != nil {
			// The install is this server's storage rather than any master's
			// fault, so it stops the loop instead of moving on.
			return StubResult{}, fmt.Errorf("zone %q from %s: %w", z.Name, ap, err)
		}
		return res, nil
	}
	if err := ctx.Err(); err != nil {
		return StubResult{}, fmt.Errorf("zone %q: %w", z.Name, err)
	}
	return StubResult{}, fmt.Errorf("zone %q: every master failed: %w", z.Name, errors.Join(failures...))
}

// ask runs the two queries against one master and returns the zone's SOA, its
// apex NS records, and the ADDITIONAL section the NS answer carried.
func (f *StubFetcher) ask(ctx context.Context, zoneName string, ap netip.AddrPort, key *store.TSIGKey) (*dns.SOA, []dns.RR, []dns.RR, error) {
	apex := dns.CanonicalName(dns.Fqdn(zoneName))

	soaReply, err := f.exchange(ctx, ap, apex, dns.TypeSOA, key)
	if err != nil {
		return nil, nil, nil, err
	}
	var soa *dns.SOA
	for _, rr := range soaReply.Answer {
		s, ok := rr.(*dns.SOA)
		// The SOA must match the requested apex.
		if ok && strings.EqualFold(dns.CanonicalName(s.Hdr.Name), apex) {
			soa = s
			break
		}
	}
	if soa == nil {
		return nil, nil, nil, fmt.Errorf("the master answered %s with no SOA for %s",
			dns.RcodeToString[soaReply.Rcode], strings.TrimSuffix(apex, "."))
	}

	nsReply, err := f.exchange(ctx, ap, apex, dns.TypeNS, key)
	if err != nil {
		return nil, nil, nil, err
	}
	var ns []dns.RR
	// The ANSWER section only.
	for _, rr := range nsReply.Answer {
		if n, ok := rr.(*dns.NS); ok && strings.EqualFold(dns.CanonicalName(n.Hdr.Name), apex) {
			ns = append(ns, n)
		}
	}
	if len(ns) == 0 {
		return nil, nil, nil, fmt.Errorf("the master answered %s with no NS for %s",
			dns.RcodeToString[nsReply.Rcode], strings.TrimSuffix(apex, "."))
	}
	return soa, ns, nsReply.Extra, nil
}

// exchange asks one question, re-asking over TCP when the answer came back
// truncated.
func (f *StubFetcher) exchange(ctx context.Context, ap netip.AddrPort, qname string, qtype uint16, key *store.TSIGKey) (*dns.Msg, error) {
	reply, err := signedExchange(ctx, "", f.tsig, ap, new(dns.Msg).SetQuestion(qname, qtype), key)
	if err != nil {
		return nil, err
	}
	if reply.Truncated {
		reply, err = signedExchange(ctx, "tcp", f.tsig, ap, new(dns.Msg).SetQuestion(qname, qtype), key)
		if err != nil {
			return nil, err
		}
	}
	if reply.Rcode != dns.RcodeSuccess {
		return nil, fmt.Errorf("%s query answered %s", dns.Type(qtype), dns.RcodeToString[reply.Rcode])
	}
	return reply, nil
}

// nsRecords stores the delegation and its addresses. In-zone nameservers require
// glue because resolving them through the stub would recurse.
func (f *StubFetcher) nsRecords(ctx context.Context, z store.Zone, ns []dns.RR, extra []dns.RR) []store.ZoneRecord {
	apex := dns.CanonicalName(dns.Fqdn(z.Name))
	recs := make([]store.ZoneRecord, 0, len(ns)*2)

	add := func(name, typ string, ttl uint32, rdata string) {
		rec, err := BuildRecord(z, RecordWrite{Name: name, Type: typ, TTL: ttl, RData: rdata}, recs, 0, false)
		if err != nil {
			slog.Warn("stub zone: a record from the master was not stored",
				"zone", z.Name, "name", name, "type", typ, "err", err)
			return
		}
		recs = append(recs, rec)
	}

	seen := make(map[string]bool, len(ns))
	for _, rr := range ns {
		n, ok := rr.(*dns.NS)
		if !ok {
			continue
		}
		add(apex, "NS", n.Hdr.Ttl, RDataOf(n))

		target := dns.CanonicalName(n.Ns)
		// One RRset can name the same server twice only if the master is
		// misbehaving, but resolving it twice would be two lookups and two
		// copies of every address.
		if seen[target] {
			continue
		}
		seen[target] = true

		var addrs []netip.Addr
		if dns.IsSubDomain(apex, target) {
			addrs = glueFor(target, extra)
			if len(addrs) == 0 {
				// Not an error, and above all not a lookup. See the glue rule
				// above: this nameserver is simply unusable.
				slog.Warn("stub zone: an in-zone nameserver arrived with no glue and is unusable",
					"zone", z.Name, "nameserver", strings.TrimSuffix(target, "."))
				continue
			}
		} else {
			res := f.res
			if res == nil {
				res = net.DefaultResolver
			}
			found, err := res.LookupNetIP(ctx, "ip", strings.TrimSuffix(target, "."))
			if err != nil {
				slog.Warn("stub zone: an out-of-zone nameserver did not resolve and is unusable",
					"zone", z.Name, "nameserver", strings.TrimSuffix(target, "."), "err", err)
				continue
			}
			addrs = found
		}
		for _, a := range addrs {
			// Unmapped so a v4 address is stored and dialled as 10.0.0.1
			// rather than ::ffff:10.0.0.1 — the same normalisation
			// primary.resolve applies, and for the same reason.
			a = a.Unmap()
			typ := "A"
			if a.Is6() {
				typ = "AAAA"
			}
			add(strings.TrimSuffix(target, "."), typ, n.Hdr.Ttl, a.String())
		}
	}
	return recs
}

// stubAbsoluteNames identifies absolute owners that cannot be represented relative
// to the stub apex.
func stubAbsoluteNames(z store.Zone, recs []store.ZoneRecord) map[string]bool {
	if !strings.EqualFold(z.Type, "stub") {
		return nil
	}
	apex := dns.CanonicalName(dns.Fqdn(z.Name))
	var out map[string]bool
	for _, r := range recs {
		if !strings.EqualFold(r.Type, "NS") || normalizeName(r.Name) != apexName {
			continue
		}
		// The rdata of an NS is its target, in the spelling RDataOf produced —
		// the same read StubUpstreams makes of the same column.
		target := dns.CanonicalName(dns.Fqdn(r.RData))
		if target == "." || dns.IsSubDomain(apex, target) {
			continue
		}
		if out == nil {
			out = make(map[string]bool)
		}
		out[normalizeName(r.RData)] = true
	}
	return out
}

// glueFor returns the addresses extra carries for name.
func glueFor(name string, extra []dns.RR) []netip.Addr {
	var out []netip.Addr
	for _, rr := range extra {
		if !strings.EqualFold(dns.CanonicalName(rr.Header().Name), name) {
			continue
		}
		switch v := rr.(type) {
		case *dns.A:
			if a, ok := netip.AddrFromSlice(v.A.To4()); ok {
				out = append(out, a)
			}
		case *dns.AAAA:
			if a, ok := netip.AddrFromSlice(v.AAAA); ok {
				out = append(out, a)
			}
		}
	}
	return out
}

// install writes the fetched delegation as one transaction and republishes it.
func (f *StubFetcher) install(ctx context.Context, z store.Zone, ap netip.AddrPort, soa *dns.SOA, recs []store.ZoneRecord, nsCount int) (StubResult, error) {
	// The write half must not be abandoned because whoever asked for the
	// fetch went away — same reasoning as Transferrer.install, and the same
	// transaction underneath. Everything cancellable has already happened.
	ctx = context.WithoutCancel(ctx)

	existing, err := f.zs.Records(ctx, z.ID)
	if err != nil {
		return StubResult{}, fmt.Errorf("reading the zone's current records: %w", err)
	}
	diff := DiffRecords(z.Name, existing, recs)

	// The operator's *current* row with the new SOA applied on top, not the
	// copy the fetch started from — see Transferrer.install for the edit this
	// re-read stops a slow fetch from silently undoing.
	current, err := f.zs.Zone(ctx, z.ID)
	if err != nil {
		return StubResult{}, fmt.Errorf("re-reading the zone before installing it: %w", err)
	}
	if !strings.EqualFold(current.Type, "stub") {
		return StubResult{}, fmt.Errorf("zone %q became type %q while the fetch was running", current.Name, current.Type)
	}
	z = current

	now := f.now()
	nowMs := now.UnixMilli()
	before := z
	z.SOANS = strings.TrimSuffix(soa.Ns, ".")
	z.SOAMbox = strings.TrimSuffix(soa.Mbox, ".")
	z.SOASerial = soa.Serial
	z.SOARefresh = soa.Refresh
	z.SOARetry = soa.Retry
	z.SOAExpire = soa.Expire
	z.SOAMinimum = soa.Minttl
	z.SOATTL = soa.Hdr.Ttl
	z.RefreshedAt = nowMs
	if contentChanged(before, z, diff) {
		z.ModifiedAt = nowMs
	}

	if err := f.zs.ReplaceRecords(ctx, z, diff.DeleteIDs(), diff.Updates(), diff.Add); err != nil {
		return StubResult{}, err
	}

	// The install committed, so a reload failure does not undo it and must not be
	// reported as a failed fetch — same reasoning as Transferrer.install.
	if f.reload != nil {
		if err := f.reload(ctx); err != nil {
			slog.Error("zone reload after a stub fetch failed", "zone", z.Name, "master", ap.String(), "err", err)
		}
	}

	return StubResult{
		Master:      ap,
		Serial:      soa.Serial,
		NS:          nsCount,
		Records:     len(recs),
		RefreshedAt: nowMs,
		// Derived through the very function the routing table is rebuilt with,
		// over the very records just written, so what this fetch reports and
		// what the next reload installs cannot disagree.
		Upstreams: StubUpstreams(NewZone(z, recs)),
	}, nil
}

// StubUpstreams returns the addresses a stub zone's queries go to, derived from the
// NS records it has fetched and the addresses stored beside them.
func StubUpstreams(z Zone) []string {
	port := strconv.Itoa(DefaultPrimaryPort)
	var out []string
	seen := map[string]bool{}
	for _, rec := range z.Records[apexName] {
		if !strings.EqualFold(rec.Type, "NS") {
			continue
		}
		// The rdata of an NS is its target, in the spelling RDataOf produced.
		rel := RelRecordName(normalizeName(rec.RData), z.Name)
		for _, addr := range z.Records[rel] {
			if !strings.EqualFold(addr.Type, "A") && !strings.EqualFold(addr.Type, "AAAA") {
				continue
			}
			ip, err := netip.ParseAddr(addr.RData)
			if err != nil {
				continue
			}
			dial := net.JoinHostPort(ip.Unmap().String(), port)
			// Two nameservers behind one address is a real deployment, and the
			// forwarder must not be told to try it twice.
			if seen[dial] {
				continue
			}
			seen[dial] = true
			out = append(out, dial)
		}
	}
	return out
}
