package api

import (
	"context"
	"log/slog"
	"net/netip"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
	"github.com/miekg/dns"
)

// ptrType is the RR type auto-PTR reads and writes.
const ptrType = "PTR"

// syncPTR updates an existing reverse zone after the forward write commits. Preserve
// unrelated PTRs and never fail the committed write on a reverse lookup error.
func (s *Server) syncPTR(ctx context.Context, old, new *store.ZoneRecord, zoneName string) {
	oldAddr, oldOK := recordAddr(old)
	newAddr, newOK := recordAddr(new)
	if !oldOK && !newOK {
		// Neither side is an address record, so there is no reverse to
		// maintain — the overwhelmingly common case, and the cheapest exit.
		return
	}

	// The forward write already committed, so the reverse half must not be
	// abandoned because the client hung up mid-request — same reasoning as
	// reloadZones (zones_handlers.go).
	ctx = context.WithoutCancel(ctx)

	zs, err := s.deps.Store.Zones().Zones(ctx)
	if err != nil {
		slog.Error("auto-ptr: reading zones failed", "err", err)
		return
	}
	names, byName := ptrZoneCandidates(zs)

	// Retire the old address before claiming the new one. An update that
	// leaves the address unchanged would otherwise meet its own PTR on the
	// way in and decline to touch it under the first-wins rule, so a renamed
	// or retyped record would keep pointing the reverse at its old name.
	if oldOK {
		s.removePTR(ctx, names, byName, oldAddr, recordFQDN(zoneName, old.Name))
	}
	if !newOK {
		return
	}
	fqdn := recordFQDN(zoneName, new.Name)
	if !new.Enabled {
		slog.Warn("auto-ptr: forward record is disabled, not writing a PTR", "addr", newAddr, "name", fqdn)
		return
	}
	s.addPTR(ctx, names, byName, newAddr, fqdn, new.TTL)
}

// retireZonePTRs removes matching PTRs using records captured before the zone
// deletion cascades.
func (s *Server) retireZonePTRs(ctx context.Context, recs []store.ZoneRecord, zoneName string) {
	type owned struct {
		addr netip.Addr
		fqdn string
	}
	var todo []owned
	for i := range recs {
		addr, ok := recordAddr(&recs[i])
		if !ok {
			continue
		}
		todo = append(todo, owned{addr: addr, fqdn: recordFQDN(zoneName, recs[i].Name)})
	}
	if len(todo) == 0 {
		// No address record in the zone means no PTR was ever written for
		// it, so there is nothing to read the zone list for.
		return
	}

	// Same reasoning as syncPTR: the delete already committed.
	ctx = context.WithoutCancel(ctx)
	zs, err := s.deps.Store.Zones().Zones(ctx)
	if err != nil {
		slog.Error("auto-ptr: reading zones failed", "err", err)
		return
	}
	names, byName := ptrZoneCandidates(zs)
	for _, o := range todo {
		s.removePTR(ctx, names, byName, o.addr, o.fqdn)
	}
}

// restoreZonePTRs writes the PTRs a zone's address records should own under zoneName
// — retireZonePTRs' opposite, and addPTR's whole-zone form.
func (s *Server) restoreZonePTRs(ctx context.Context, recs []store.ZoneRecord, zoneName string) {
	type owned struct {
		addr netip.Addr
		fqdn string
		ttl  uint32
	}
	var todo []owned
	for i := range recs {
		// A disabled record answers nothing forward, so it gets no PTR —
		// the same rule syncPTR applies to a single write.
		if !recs[i].Enabled {
			continue
		}
		addr, ok := recordAddr(&recs[i])
		if !ok {
			continue
		}
		todo = append(todo, owned{addr: addr, fqdn: recordFQDN(zoneName, recs[i].Name), ttl: recs[i].TTL})
	}
	if len(todo) == 0 {
		return
	}

	// Same reasoning as syncPTR: the zone write already committed.
	ctx = context.WithoutCancel(ctx)
	zs, err := s.deps.Store.Zones().Zones(ctx)
	if err != nil {
		slog.Error("auto-ptr: reading zones failed", "err", err)
		return
	}
	names, byName := ptrZoneCandidates(zs)
	for _, o := range todo {
		s.addPTR(ctx, names, byName, o.addr, o.fqdn, o.ttl)
	}
}

// ownsPTRs reports whether a zone in this state is one auto-PTR maintains
// reverse entries for — the same test ptrZoneCandidates applies, asked about
// one zone rather than used to filter a list.
func ownsPTRs(z store.Zone) bool {
	return z.Enabled && z.Type == zoneTypePrimary
}

// syncZonePTRsAfterPatch moves the PTRs a zone's records own to match what the patch
// did to the zone itself.
func (s *Server) syncZonePTRsAfterPatch(ctx context.Context, before, after store.Zone) {
	renamed := !strings.EqualFold(before.Name, after.Name)
	wasOwner, isOwner := ownsPTRs(before), ownsPTRs(after)
	if !renamed && wasOwner == isOwner {
		return
	}
	// The zone's own records, which are unchanged by a zone patch — only
	// the name they hang under is.
	recs, err := s.deps.Store.Zones().Records(context.WithoutCancel(ctx), after.ID)
	if err != nil {
		slog.Error("auto-ptr: reading zone records after a zone patch failed", "zone", after.ID, "err", err)
		return
	}
	if wasOwner && (renamed || !isOwner) {
		s.retireZonePTRs(ctx, recs, before.Name)
	}
	if isOwner && (renamed || !wasOwner) {
		s.restoreZonePTRs(ctx, recs, after.Name)
	}
}

// recordAddr returns the address rec points at. ok is false when rec is
// absent or is not an address record: A and AAAA are the only types whose
// rdata is an address, and every other type has no reverse name to derive.
func recordAddr(rec *store.ZoneRecord) (netip.Addr, bool) {
	if rec == nil || (rec.Type != "A" && rec.Type != "AAAA") {
		return netip.Addr{}, false
	}
	addr, err := netip.ParseAddr(strings.TrimSpace(rec.RData))
	if err != nil {
		// buildZoneRecord parses every write with dns.NewRR before it lands,
		// so an A/AAAA row whose rdata isn't an address should not exist;
		// declining to guess at one is better than writing a PTR for an
		// address nobody asked for.
		slog.Warn("auto-ptr: address record has unparseable rdata", "rdata", rec.RData, "err", err)
		return netip.Addr{}, false
	}
	return addr, true
}

// recordFQDN is a record's owner name in the form PTR rdata takes: fully
// qualified, trailing dot included.
func recordFQDN(zoneName, relName string) string {
	return dns.Fqdn(zones.RecordFQDN(zoneName, relName))
}

// ptrZoneCandidates returns normalized apexes and their enabled primary zones for
// auto-PTR.
func ptrZoneCandidates(zs []store.Zone) ([]string, map[string]store.Zone) {
	names := make([]string, 0, len(zs))
	byName := make(map[string]store.Zone, len(zs))
	for _, z := range zs {
		if !z.Enabled || z.Type != zoneTypePrimary {
			continue
		}
		// ReverseZoneFor normalizes the apexes it is given and returns the
		// normalized form, so the map has to be keyed the same way.
		name := strings.ToLower(strings.TrimSuffix(z.Name, "."))
		names = append(names, name)
		byName[name] = z
	}
	return names, byName
}

// reverseZoneFor resolves addr to the zone that holds its PTR and the record
// name within it. ok is false when nothing covers the address.
func reverseZoneFor(names []string, byName map[string]store.Zone, addr netip.Addr, fqdn string) (store.Zone, string, bool) {
	zoneName, rel, ok := zones.ReverseZoneFor(addr, names)
	if !ok {
		// Neither an error nor a warning: most deployments hold no reverse zone at
		// all, and auto-PTR must never invent one.
		slog.Debug("auto-ptr: no reverse zone covers this address", "addr", addr, "name", fqdn)
		return store.Zone{}, "", false
	}
	rev, ok := byName[zoneName]
	if !ok {
		// Unreachable: ReverseZoneFor only ever returns a name it was given.
		return store.Zone{}, "", false
	}
	return rev, rel, true
}

// addPTR writes the PTR for addr, unless the address already has one or the
// reverse zone would refuse the record from a user.
func (s *Server) addPTR(ctx context.Context, names []string, byName map[string]store.Zone, addr netip.Addr, fqdn string, ttl uint32) {
	rev, rel, ok := reverseZoneFor(names, byName, addr, fqdn)
	if !ok {
		return
	}
	recs, err := s.deps.Store.Zones().Records(ctx, rev.ID)
	if err != nil {
		slog.Error("auto-ptr: reading reverse zone records failed", "zone", rev.Name, "err", err)
		return
	}
	for _, e := range recs {
		if e.Type != ptrType || !strings.EqualFold(e.Name, rel) {
			continue
		}
		slog.Warn("auto-ptr: address already has a PTR, leaving it", "addr", addr, "ptr", e.RData, "name", fqdn)
		return
	}
	// Run the same validation as a manual write so apex and CNAME rules still apply.
	rec, _, reason, ok := buildZoneRecord(rev, zoneRecordWrite{
		Name:  rel,
		Type:  ptrType,
		TTL:   ttl,
		RData: fqdn,
	}, recs, 0, false)
	if !ok {
		slog.Warn("auto-ptr: reverse zone will not accept this PTR, leaving it alone",
			"addr", addr, "zone", rev.Name, "record", rel, "name", fqdn, "reason", reason)
		return
	}
	if _, err := s.deps.Store.Zones().AddRecord(ctx, rec); err != nil {
		slog.Error("auto-ptr: writing PTR failed", "zone", rev.Name, "name", rel, "err", err)
		return
	}
	s.bumpPTRZoneSerial(ctx, rev)
}

// removePTR drops the PTR for addr, but only while it still points at fqdn.
func (s *Server) removePTR(ctx context.Context, names []string, byName map[string]store.Zone, addr netip.Addr, fqdn string) {
	rev, rel, ok := reverseZoneFor(names, byName, addr, fqdn)
	if !ok {
		return
	}
	recs, err := s.deps.Store.Zones().Records(ctx, rev.ID)
	if err != nil {
		slog.Error("auto-ptr: reading reverse zone records failed", "zone", rev.Name, "err", err)
		return
	}
	var removed bool
	for _, e := range recs {
		if e.Type != ptrType || !strings.EqualFold(e.Name, rel) {
			continue
		}
		// Only if it still points at this name.
		if !strings.EqualFold(dns.Fqdn(e.RData), fqdn) {
			slog.Warn("auto-ptr: PTR points at another name, leaving it", "addr", addr, "ptr", e.RData, "name", fqdn)
			continue
		}
		if err := s.deps.Store.Zones().DeleteRecord(ctx, e.ID); err != nil {
			slog.Error("auto-ptr: removing PTR failed", "zone", rev.Name, "name", rel, "err", err)
			continue
		}
		removed = true
	}
	if removed {
		s.bumpPTRZoneSerial(ctx, rev)
	}
}

// bumpPTRZoneSerial advances the reverse zone's SOA serial: auto-PTR changed that
// zone's contents, not just the forward zone the request addressed.
func (s *Server) bumpPTRZoneSerial(ctx context.Context, rev store.Zone) {
	if err := s.deps.Store.Zones().BumpSerial(ctx, rev.ID); err != nil {
		slog.Error("auto-ptr: bumping reverse zone serial failed", "zone", rev.Name, "err", err)
	}
	s.notifyZones()
}
