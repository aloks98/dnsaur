package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// forEachDriverPair runs fn once per (main, replica) driver combination, each
// side its own store: the deployment this exists for is a postgres main and a
// sqlite replica, and a bundle has to cross that boundary with the main's ids
// intact.
//
// postgres→postgres is deliberately absent. openPostgres hands every caller
// the same database, so that pair would be one box importing its own export —
// every "the replica did not have this before" assertion would be vacuous,
// and re-applying a bundle is already covered by the second ImportBundle in
// the round trip below.
func forEachDriverPair(t *testing.T, fn func(t *testing.T, main, replica Store)) {
	drivers := []struct {
		name string
		open func(*testing.T) Store
	}{{"sqlite", openSQLite}, {"postgres", openPostgres}}
	for _, m := range drivers {
		for _, r := range drivers {
			if m.name == "postgres" && r.name == "postgres" {
				continue
			}
			t.Run(m.name+"-to-"+r.name, func(t *testing.T) { fn(t, m.open(t), r.open(t)) })
		}
	}
}

// fixtureSeq numbers this file's fixture names apart. The postgres halves
// share one database that outlives the process (openPostgres), so a group
// name, list URL, key name, zone name or client matcher reused by a later
// subtest — or by a second `-count=2` pass — is a uniqueness violation rather
// than a fresh row. It starts from the clock for the second of those.
var fixtureSeq = func() *atomic.Int64 {
	var n atomic.Int64
	n.Store(time.Now().UnixMilli() & 0xffffff)
	return &n
}()

type fixture struct{ group, matcher, listURL, key, zone, scope, subnet string }

func newFixture() fixture {
	n := fixtureSeq.Add(1)
	return fixture{
		group:   fmt.Sprintf("kids-%d", n),
		matcher: fmt.Sprintf("10.%d.%d.%d", n>>16&0xff, n>>8&0xff, n&0xff),
		listURL: fmt.Sprintf("https://example.com/ads-%d.txt", n),
		key:     fmt.Sprintf("xfer-%d.example.", n),
		zone:    fmt.Sprintf("e%d.example", n),
		scope:   fmt.Sprintf("lan-%d", n),
		subnet:  fmt.Sprintf("10.%d.%d", n>>8&0xff, n&0xff),
	}
}

// cidr and host are this fixture's own /24 and an address in it, so two
// fixtures never write the same reservation into the same scope.
func (f fixture) cidr() string      { return f.subnet + ".0/24" }
func (f fixture) host(n int) string { return fmt.Sprintf("%s.%d", f.subnet, n) }

// TestBundleRoundTripKeepsIDs is §4.1: the replica writes the main's rows
// under the main's ids, so every foreign key in the bundle — and every
// rule_id and list_id in the query log afterwards — means the same row on
// both boxes.
func TestBundleRoundTripKeepsIDs(t *testing.T) {
	forEachDriverPair(t, func(t *testing.T, main, replica Store) {
		ctx := t.Context()
		f := newFixture()

		gid, err := main.Clients().AddGroup(ctx, f.group)
		if err != nil {
			t.Fatal(err)
		}
		cid, err := main.Clients().AddClient(ctx, Client{Name: "tablet", Matcher: f.matcher, GroupID: gid})
		if err != nil {
			t.Fatal(err)
		}
		lid, err := main.Filters().AddList(ctx, List{Name: "ads", URL: f.listURL, Kind: "block", Enabled: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := main.Filters().AssignList(ctx, gid, lid); err != nil {
			t.Fatal(err)
		}
		rid, err := main.Filters().AddRule(ctx, Rule{GroupID: gid, Action: "allow", Pattern: "cdn.example"})
		if err != nil {
			t.Fatal(err)
		}
		kid, err := main.TSIGKeys().Create(ctx, TSIGKey{Name: f.key, Algorithm: "hmac-sha256.", Secret: "c2VjcmV0"})
		if err != nil {
			t.Fatal(err)
		}
		zid, err := main.Zones().AddZone(ctx, Zone{
			Name: f.zone, Type: "primary", Enabled: true,
			SOANS: "ns1." + f.zone, SOAMbox: "hostmaster." + f.zone, SOASerial: 7,
			TSIGKeyID: kid, AllowTransfer: "key:" + f.key,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := main.Zones().AddRecord(ctx, ZoneRecord{ZoneID: zid, Name: "www", Type: "A", TTL: 300, RData: "10.0.0.1", Enabled: true}); err != nil {
			t.Fatal(err)
		}
		wantScope := scopeFixture(f)
		created, err := main.DHCP().AddScope(ctx, wantScope)
		if err != nil {
			t.Fatal(err)
		}
		scopeID := created.ID
		wantScope.ID = scopeID
		if got, err := main.DHCP().Scope(ctx, scopeID); err != nil {
			t.Fatal(err)
		} else {
			wantScope = storedAs(wantScope, got)
		}
		wantRes := []Reservation{
			{ScopeID: scopeID, MAC: "aa:bb:cc:00:00:01", IP: f.host(10), Hostname: "printer-1", CreatedAt: 1757800000000, ModifiedAt: 1757800000000},
			{ScopeID: scopeID, MAC: "aa:bb:cc:00:00:02", IP: f.host(11), Comment: "the nas", CreatedAt: 1757800000000, ModifiedAt: 1757800000000},
		}
		for i := range wantRes {
			if wantRes[i].ID, err = main.DHCP().AddReservation(ctx, wantRes[i]); err != nil {
				t.Fatal(err)
			}
		}
		if err := main.Settings().Set(ctx, "blocking.mode", "nxdomain"); err != nil {
			t.Fatal(err)
		}
		if err := main.Settings().Set(ctx, "serve.dot.listen", ":8853"); err != nil {
			t.Fatal(err)
		}

		b, err := main.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if b.Format != BundleFormat {
			t.Errorf("bundle format = %d, want %d", b.Format, BundleFormat)
		}
		if want, err := main.Settings().ConfigVersion(ctx); err != nil || b.ConfigVersion != want {
			t.Errorf("bundle config_version = %d (err %v), want the main's %d", b.ConfigVersion, err, want)
		}
		if _, local := b.Settings["serve.dot.listen"]; local {
			t.Error("serve.* is instance-local and must not be exported")
		}
		if b.Settings["blocking.mode"] != "nxdomain" {
			t.Errorf("blocking.mode in the bundle = %q, want nxdomain", b.Settings["blocking.mode"])
		}
		var exported *Zone
		for i, z := range b.Zones {
			if z.Type == "internal" {
				t.Fatalf("built-in zone %q rode in the bundle; both boxes seed their own (§4.2)", z.Name)
			}
			if z.ID == zid {
				exported = &b.Zones[i]
			}
		}
		if exported == nil {
			t.Fatalf("zone %d is not in the bundle: %+v", zid, b.Zones)
		}
		if exported.Name != f.zone || exported.Type != "primary" || exported.TSIGKeyID != kid || exported.AllowTransfer != "key:"+f.key {
			t.Errorf("exported zone = %+v, want the definition the main holds", *exported)
		}

		if err := replica.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}

		cs, err := replica.Clients().Clients(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var client Client
		for _, c := range cs {
			if c.ID == cid {
				client = c
			}
		}
		if client.GroupID != gid || client.Name != "tablet" || client.Matcher != f.matcher {
			t.Errorf("client %d on the replica = %+v, want the main's row in group %d", cid, client, gid)
		}
		ls, err := replica.Filters().ListsForGroup(ctx, gid)
		if err != nil || len(ls) != 1 || ls[0].ID != lid || ls[0].URL != f.listURL {
			t.Errorf("lists for group %d on the replica = %+v (err %v), want list %d", gid, ls, err, lid)
		}
		rs, err := replica.Filters().Rules(ctx, gid)
		if err != nil || len(rs) != 1 || rs[0].ID != rid || rs[0].Pattern != "cdn.example" {
			t.Errorf("rules for group %d on the replica = %+v (err %v), want rule %d", gid, rs, err, rid)
		}
		if k, ok, err := replica.TSIGKeys().Get(ctx, kid); err != nil || !ok || k.Secret != "c2VjcmV0" || k.Name != f.key {
			t.Errorf("key %d on the replica = %+v (ok %v, err %v), want the main's secret", kid, k, ok, err)
		}
		if v, ok, err := replica.Settings().Get(ctx, "blocking.mode"); err != nil || !ok || v != "nxdomain" {
			t.Errorf("blocking.mode on the replica = %q (ok %v, err %v)", v, ok, err)
		}
		if _, ok, err := replica.Settings().Get(ctx, "serve.dot.listen"); err != nil || ok {
			t.Errorf("serve.dot.listen reached the replica (ok %v, err %v); §4.3 keeps it local", ok, err)
		}

		// DHCP §4.3/§4.4: both tables travel, under the main's ids, so a
		// reservation names the same scope on both boxes.
		if got, err := replica.DHCP().Scope(ctx, scopeID); err != nil || !reflect.DeepEqual(got, wantScope) {
			t.Errorf("scope %d on the replica = %+v (err %v), want the main's %+v", scopeID, got, err, wantScope)
		}
		gotRes, err := replica.DHCP().Reservations(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range wantRes {
			if got := reservationByID(gotRes, w.ID); got != w {
				t.Errorf("reservation %d on the replica = %+v, want the main's %+v", w.ID, got, w)
			}
		}

		// Records never travel: the replica's secondary transfers them.
		recs, err := replica.Zones().Records(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range recs {
			if r.Name == "www" && r.RData == "10.0.0.1" {
				t.Fatalf("the bundle carried a zone record: %+v", r)
			}
		}

		// §4.2: the built-ins are seeded by each box's own migrations and
		// are in no bundle, so an import must leave every one of them alone.
		zs, err := replica.Zones().Zones(ctx)
		if err != nil {
			t.Fatal(err)
		}
		internal := map[string]string{}
		for _, z := range zs {
			internal[z.Name] = z.Type
		}
		for _, name := range BuiltinZones {
			if internal[name] != "internal" {
				t.Errorf("built-in zone %q on the replica is %q after an import that carried none, want it untouched", name, internal[name])
			}
		}

		// Re-applying the same bundle is what the replica does every time
		// the main's version moves without its config changing.
		if err := replica.ImportBundle(ctx, b); err != nil {
			t.Fatalf("second import of the same bundle: %v", err)
		}

		// §4.1: the sequences are advanced past the imported ids, so a
		// promotion does not hand a new row an id the main already used.
		nid, err := replica.Clients().AddGroup(ctx, f.group+"-after")
		if err != nil || nid <= gid {
			t.Fatalf("group added on the replica after an import = %d (err %v), want an id above the imported %d", nid, err, gid)
		}
	})
}

// TestImportBundleDeletesWhatTheBundleLacks is the delete half of §5: a
// bundle is the whole config, so a row the main dropped has to go, children
// first — these foreign keys have no ON DELETE CASCADE.
func TestImportBundleDeletesWhatTheBundleLacks(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		f := newFixture()
		gid, err := s.Clients().AddGroup(ctx, f.group)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Clients().AddClient(ctx, Client{Name: "c", Matcher: f.matcher, GroupID: gid}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Filters().AddRule(ctx, Rule{GroupID: gid, Action: "block", Pattern: "ads.example"}); err != nil {
			t.Fatal(err)
		}
		// Two scopes: one the bundle keeps, holding one reservation it keeps
		// and one it drops, and one the bundle drops whole.
		two := newFixture()
		kept, err := s.DHCP().AddScope(ctx, scopeFixture(f))
		if err != nil {
			t.Fatal(err)
		}
		keptScope := kept.ID
		dropped, err := s.DHCP().AddScope(ctx, scopeFixture(two))
		if err != nil {
			t.Fatal(err)
		}
		droppedScope := dropped.ID
		keptRes, err := s.DHCP().AddReservation(ctx, Reservation{ScopeID: keptScope, MAC: "aa:bb:cc:00:01:01", IP: f.host(10)})
		if err != nil {
			t.Fatal(err)
		}
		droppedRes, err := s.DHCP().AddReservation(ctx, Reservation{ScopeID: keptScope, MAC: "aa:bb:cc:00:01:02", IP: f.host(11)})
		if err != nil {
			t.Fatal(err)
		}
		orphanRes, err := s.DHCP().AddReservation(ctx, Reservation{ScopeID: droppedScope, MAC: "aa:bb:cc:00:01:03", IP: two.host(10)})
		if err != nil {
			t.Fatal(err)
		}

		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// Drop the group from the bundle; its client and its rule must go
		// with it.
		b.Groups = b.Groups[:len(b.Groups)-1]
		b.Clients = nil
		b.Rules = nil
		// And drop one reservation on its own, plus a whole scope — whose
		// reservation has to go before the scope can.
		b.Scopes = slices.DeleteFunc(b.Scopes, func(sc Scope) bool { return sc.ID == droppedScope })
		b.Reservations = slices.DeleteFunc(b.Reservations, func(r Reservation) bool {
			return r.ID == droppedRes || r.ID == orphanRes
		})
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}
		gs, err := s.Clients().Groups(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, g := range gs {
			if g.ID == gid {
				t.Fatal("the group survived an import whose bundle lacked it")
			}
		}

		scopes, err := s.DHCP().Scopes(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if !hasScope(scopes, keptScope) {
			t.Errorf("scope %d went with an import that still carried it", keptScope)
		}
		if hasScope(scopes, droppedScope) {
			t.Errorf("scope %d survived an import whose bundle lacked it", droppedScope)
		}
		rs, err := s.DHCP().Reservations(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if reservationByID(rs, keptRes).ID != keptRes {
			t.Errorf("reservation %d went with an import that still carried it", keptRes)
		}
		for _, id := range []int64{droppedRes, orphanRes} {
			if reservationByID(rs, id).ID == id {
				t.Errorf("reservation %d survived an import whose bundle lacked it", id)
			}
		}
	})
}

// TestImportBundleIsAllOrNothing is §5's "partial application is not a state
// the replica can be in", and the version bump is part of it: a replica that
// recorded a version it did not manage to apply would stop pulling the config
// it is missing.
func TestImportBundleIsAllOrNothing(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		f := newFixture()
		before, err := s.Settings().ConfigVersion(ctx)
		if err != nil {
			t.Fatal(err)
		}
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		b.Clients = append(b.Clients, Client{ID: 99, Name: "orphan", Matcher: f.matcher, GroupID: 4242}) // dangling group_id
		if err := s.ImportBundle(ctx, b); err == nil {
			t.Fatal("an import with a dangling group_id succeeded")
		}
		after, err := s.Settings().ConfigVersion(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if after != before {
			t.Errorf("config_version moved %d -> %d on a failed import", before, after)
		}
		cs, err := s.Clients().Clients(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range cs {
			if c.ID == 99 {
				t.Fatal("a partial import left a row behind")
			}
		}
	})
}

// TestImportBundleRefusesUnknownFormat is §10's "upgrade the replica first":
// a format this build does not know is refused whole, not applied in the part
// it happens to understand.
func TestImportBundleRefusesUnknownFormat(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		b.Format = BundleFormat + 1
		if err := s.ImportBundle(ctx, b); err == nil || !strings.Contains(err.Error(), "format") {
			t.Fatalf("import of an unknown format = %v, want a refusal naming the format", err)
		}
	})
}

// TestImportBundleRefusesFormatOne is the older main meeting a round-two
// replica: its scopes carry pool_start/pool_end, which decode here as no
// pools at all. Applying it would strip every pool on this box, so it is
// refused whole — nothing pruned, the version left where it was — with both
// formats named and the side to upgrade.
func TestImportBundleRefusesFormatOne(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		f := newFixture()
		created, err := s.DHCP().AddScope(ctx, scopeFixture(f))
		if err != nil {
			t.Fatal(err)
		}
		id := created.ID
		before, err := s.Settings().ConfigVersion(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// A format-1 bundle without this scope: were it applied, the scope
		// here would be pruned and the one it carries left with no pools.
		var b Bundle
		if err := json.Unmarshal([]byte(`{"format":1,"scopes":[{"id":1,"name":"lan","cidr":"10.0.0.0/24","pool_start":"10.0.0.100","pool_end":"10.0.0.200"}]}`), &b); err != nil {
			t.Fatal(err)
		}
		err = s.ImportBundle(ctx, b)
		if want := "bundle format 1 from the main, this box reads format 2: upgrade the main"; err == nil || err.Error() != want {
			t.Fatalf("import of a format-1 bundle = %v, want %q", err, want)
		}
		if after, _ := s.Settings().ConfigVersion(ctx); after != before {
			t.Errorf("a refused bundle moved config_version %d -> %d", before, after)
		}
		if got, err := s.DHCP().Scope(ctx, id); err != nil || len(got.Pools) != 2 {
			t.Errorf("scope %d after a refused bundle = %+v (err %v), want it and its pools untouched", id, got, err)
		}
	})
}

// TestImportBundleRefusesToOverwriteABuiltinZone is the other half of §4.2's
// "both boxes seed their own". An id that lands on an RFC 6303 zone would
// rewrite it into a synced one, and the prune exempts internal zones, so that
// row would then be stuck on this box for good. Refused rather than silently
// skipped: two boxes disagreeing with nothing to say so is worse than a pull
// that fails and says why.
// TestImportBundleReseatsABuiltinZoneTheBundleCollidesWith is the case an
// older main meets a newer replica: the main's user zones sit at ids its
// built-ins were seeded after, while a fresh replica seeded its built-ins
// first, at exactly those ids. The bundle's zone must take its id (§4.1),
// and the built-in must survive by name — with its records — at another.
func TestImportBundleReseatsABuiltinZoneTheBundleCollidesWith(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		f := newFixture()
		zid, err := s.Zones().AddZone(ctx, Zone{Name: f.zone, Type: "primary", Enabled: true, SOANS: "ns1." + f.zone})
		if err != nil {
			t.Fatal(err)
		}
		builtin := builtinZoneID(t, s, BuiltinZones[0])
		before, err := s.Zones().Records(ctx, builtin)
		if err != nil {
			t.Fatal(err)
		}
		if len(before) == 0 {
			t.Fatalf("built-in zone %q has no records to carry over", BuiltinZones[0])
		}

		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for i := range b.Zones {
			if b.Zones[i].ID == zid {
				b.Zones[i].ID = builtin
			}
		}
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatalf("import colliding with a built-in zone: %v", err)
		}

		// The bundle's zone holds the id now.
		if z, err := s.Zones().Zone(ctx, builtin); err != nil || z.Name != f.zone || z.Type != "primary" {
			t.Errorf("zone %d after the import = %+v (err %v), want the bundle's %q", builtin, z, err, f.zone)
		}
		// The built-in moved rather than died: same name, same type, same
		// records, a different id.
		moved := builtinZoneID(t, s, BuiltinZones[0])
		if moved == builtin {
			t.Fatalf("built-in zone %q still at id %d after the import", BuiltinZones[0], builtin)
		}
		after, err := s.Zones().Records(ctx, moved)
		if err != nil {
			t.Fatal(err)
		}
		if len(after) != len(before) {
			t.Errorf("built-in zone %q has %d records after re-seating, had %d", BuiltinZones[0], len(after), len(before))
		}
		// Every built-in is still there, once.
		zs, err := s.Zones().Zones(ctx)
		if err != nil {
			t.Fatal(err)
		}
		internal := 0
		for _, z := range zs {
			if z.Type == "internal" {
				internal++
			}
		}
		if internal != len(BuiltinZones) {
			t.Errorf("%d internal zones after the import, want %d", internal, len(BuiltinZones))
		}
		// The prune took the zone's old row, so the name exists exactly once,
		// at the bundle's id. (The freed id itself may be reused by the
		// re-seeded built-in — the sequence is past everything the bundle
		// wrote, and that is all §4.1 needs.)
		for _, z := range zs {
			if z.Name == f.zone && z.ID != builtin {
				t.Errorf("zone %q also at id %d after the import, want only id %d", f.zone, z.ID, builtin)
			}
		}
	})
}

// builtinZoneID finds the built-in zone of the given name, whatever id this
// box seeded it at.
func builtinZoneID(t *testing.T, s Store, name string) int64 {
	t.Helper()
	zs, err := s.Zones().Zones(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	for _, z := range zs {
		if z.Name == name && z.Type == "internal" {
			return z.ID
		}
	}
	t.Fatalf("no built-in zone %q", name)
	return 0
}

// TestImportBundleLeavesLocalSettingsAlone is §4.3 enforced on the receiving
// side. A bundle arrives over HTTP from another box, so filtering on export
// is only half of it: a main that names this replica's listen address must
// not be able to move it, and a key this box set for itself must not be
// pruned as "absent from the bundle".
func TestImportBundleLeavesLocalSettingsAlone(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		if err := s.Settings().Set(ctx, "serve.dot.listen", ":8853"); err != nil {
			t.Fatal(err)
		}
		if err := s.Settings().Set(ctx, "sync.peer_url", "https://main.example"); err != nil {
			t.Fatal(err)
		}
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// One local key the bundle names, one it does not: overwriting and
		// pruning are two different ways to lose the same setting.
		b.Settings["serve.dot.listen"] = ":9999"
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}
		for key, want := range map[string]string{"serve.dot.listen": ":8853", "sync.peer_url": "https://main.example"} {
			if v, ok, err := s.Settings().Get(ctx, key); err != nil || !ok || v != want {
				t.Errorf("%s after an import = %q (ok %v, err %v), want this instance's own %q", key, v, ok, err, want)
			}
		}
	})
}

// TestImportBundleKeepsAZonesTransferState is §5's "a zone whose derived
// secondary already exists keeps its transfer state". A config pull that
// reverted soa_serial, refreshed_at or expires_at would make a serving
// secondary forget what it transferred — and a serial pushed backwards is the
// one inconsistency nothing downstream can detect.
func TestImportBundleKeepsAZonesTransferState(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		f := newFixture()
		zid, err := s.Zones().AddZone(ctx, Zone{Name: f.zone, Type: "secondary", Enabled: true, Primaries: "10.0.0.1:53"})
		if err != nil {
			t.Fatal(err)
		}
		// The bundle is taken before this box transfers anything, so it
		// carries the zone's starting state — serial 1, never refreshed.
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}

		// A transfer lands, through the writers that own these columns.
		z, err := s.Zones().Zone(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		const (
			serial      = 2026091101
			refreshedAt = 1757580000000
			expiresAt   = 1758184800000
		)
		z.SOASerial, z.RefreshedAt, z.ExpiresAt, z.ModifiedAt = serial, refreshedAt, expiresAt, refreshedAt
		if err := s.Zones().UpdateZone(ctx, z); err != nil {
			t.Fatal(err)
		}
		if err := s.Zones().NoteTransferAttempt(ctx, zid, refreshedAt, "primary refused the key"); err != nil {
			t.Fatal(err)
		}

		// Meanwhile the main edited a definition column, and that is the
		// only thing the import may move.
		for i := range b.Zones {
			if b.Zones[i].ID == zid {
				b.Zones[i].NotifyTo = "10.0.0.9:53"
			}
		}
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}

		after, err := s.Zones().Zone(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		if after.NotifyTo != "10.0.0.9:53" {
			t.Errorf("notify_to after the import = %q, want the bundle's definition", after.NotifyTo)
		}
		if after.SOASerial != serial || after.RefreshedAt != refreshedAt || after.ExpiresAt != expiresAt {
			t.Errorf("transfer state after the import = serial %d, refreshed %d, expires %d; want %d/%d/%d untouched",
				after.SOASerial, after.RefreshedAt, after.ExpiresAt, serial, refreshedAt, expiresAt)
		}
		if after.LastError != "primary refused the key" || after.LastAttempt != refreshedAt {
			t.Errorf("last attempt after the import = %q at %d, want the failure this box recorded", after.LastError, after.LastAttempt)
		}
	})
}

// TestImportBundleSurvivesAUniqueKeySwap is the swap the prune cannot help
// with: a matcher or a group name moved between two rows that both survive.
// Applied row by row it hits the unique index halfway through — and because
// the bundle does not change, every later poll would fail in the same place,
// so the replica would never apply that config at all.
func TestImportBundleSurvivesAUniqueKeySwap(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		one, two := newFixture(), newFixture()
		g1, err := s.Clients().AddGroup(ctx, one.group)
		if err != nil {
			t.Fatal(err)
		}
		g2, err := s.Clients().AddGroup(ctx, two.group)
		if err != nil {
			t.Fatal(err)
		}
		c1, err := s.Clients().AddClient(ctx, Client{Name: "a", Matcher: one.matcher, GroupID: g1})
		if err != nil {
			t.Fatal(err)
		}
		c2, err := s.Clients().AddClient(ctx, Client{Name: "b", Matcher: two.matcher, GroupID: g2})
		if err != nil {
			t.Fatal(err)
		}
		first, err := s.DHCP().AddScope(ctx, scopeFixture(one))
		if err != nil {
			t.Fatal(err)
		}
		s1 := first.ID
		second, err := s.DHCP().AddScope(ctx, scopeFixture(two))
		if err != nil {
			t.Fatal(err)
		}
		s2 := second.ID
		const mac1, mac2 = "aa:bb:cc:00:02:01", "aa:bb:cc:00:02:02"
		r1, err := s.DHCP().AddReservation(ctx, Reservation{ScopeID: s1, MAC: mac1, IP: one.host(10)})
		if err != nil {
			t.Fatal(err)
		}
		r2, err := s.DHCP().AddReservation(ctx, Reservation{ScopeID: s1, MAC: mac2, IP: one.host(11)})
		if err != nil {
			t.Fatal(err)
		}
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}

		// The main swapped both pairs; this box still holds them the other
		// way round.
		for i := range b.Groups {
			switch b.Groups[i].ID {
			case g1:
				b.Groups[i].Name = two.group
			case g2:
				b.Groups[i].Name = one.group
			}
		}
		for i := range b.Clients {
			switch b.Clients[i].ID {
			case c1:
				b.Clients[i].Matcher = two.matcher
			case c2:
				b.Clients[i].Matcher = one.matcher
			}
		}
		// Two scopes trading names, and two reservations in one scope trading
		// both halves of their pair: the NICs swapped between machines and
		// the addresses swapped with them.
		for i := range b.Scopes {
			switch b.Scopes[i].ID {
			case s1:
				b.Scopes[i].Name = two.scope
			case s2:
				b.Scopes[i].Name = one.scope
			}
		}
		for i := range b.Reservations {
			switch b.Reservations[i].ID {
			case r1:
				b.Reservations[i].MAC, b.Reservations[i].IP = mac2, one.host(11)
			case r2:
				b.Reservations[i].MAC, b.Reservations[i].IP = mac1, one.host(10)
			}
		}
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatalf("import of a bundle that swaps two unique keys: %v", err)
		}

		groups, err := s.Clients().Groups(ctx)
		if err != nil {
			t.Fatal(err)
		}
		names := map[int64]string{}
		for _, g := range groups {
			names[g.ID] = g.Name
		}
		if names[g1] != two.group || names[g2] != one.group {
			t.Errorf("group names after the swap = %q / %q, want %q / %q", names[g1], names[g2], two.group, one.group)
		}
		clients, err := s.Clients().Clients(ctx)
		if err != nil {
			t.Fatal(err)
		}
		matchers := map[int64]string{}
		for _, c := range clients {
			matchers[c.ID] = c.Matcher
		}
		if matchers[c1] != two.matcher || matchers[c2] != one.matcher {
			t.Errorf("client matchers after the swap = %q / %q, want %q / %q", matchers[c1], matchers[c2], two.matcher, one.matcher)
		}
		scopes, err := s.DHCP().Scopes(ctx)
		if err != nil {
			t.Fatal(err)
		}
		scopeNames := map[int64]string{}
		for _, sc := range scopes {
			scopeNames[sc.ID] = sc.Name
		}
		if scopeNames[s1] != two.scope || scopeNames[s2] != one.scope {
			t.Errorf("scope names after the swap = %q / %q, want %q / %q", scopeNames[s1], scopeNames[s2], two.scope, one.scope)
		}
		rs, err := s.DHCP().Reservations(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if got := reservationByID(rs, r1); got.IP != one.host(11) || got.MAC != mac2 {
			t.Errorf("reservation %d after the swap = %q at %q, want %q at %q", r1, got.MAC, got.IP, mac2, one.host(11))
		}
		if got := reservationByID(rs, r2); got.IP != one.host(10) || got.MAC != mac1 {
			t.Errorf("reservation %d after the swap = %q at %q, want %q at %q", r2, got.MAC, got.IP, mac1, one.host(10))
		}
	})
}

// TestImportBundleSurvivesASentinelShapedName is the other half of the swap
// problem, and the reason the parking sentinel carries a nonce rather than a
// constant prefix. Parked values cannot collide with each other, but they can
// collide with a value the bundle is about to write: a group named after the
// sentinel another row is parked on is a legal configuration, and under a
// constant prefix the upsert lands on it before that row is reached — the
// same permanent wedge, reached by typing a name.
func TestImportBundleSurvivesASentinelShapedName(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		one, two := newFixture(), newFixture()
		g1, err := s.Clients().AddGroup(ctx, one.group)
		if err != nil {
			t.Fatal(err)
		}
		g2, err := s.Clients().AddGroup(ctx, two.group)
		if err != nil {
			t.Fatal(err)
		}
		// Exactly what a constant "import:" prefix would park g2 on, sitting
		// on g2 itself as an ordinary name — groups.name is free text.
		sentinel := fmt.Sprintf("import:%d", g2)
		if err := s.Clients().RenameGroup(ctx, g2, sentinel); err != nil {
			t.Fatal(err)
		}

		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// The main moved that name onto the lower id, which is upserted
		// first, while g2 is still parked.
		for i := range b.Groups {
			switch b.Groups[i].ID {
			case g1:
				b.Groups[i].Name = sentinel
			case g2:
				b.Groups[i].Name = two.group
			}
		}
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatalf("import of a bundle whose value matches a parking sentinel: %v", err)
		}

		groups, err := s.Clients().Groups(ctx)
		if err != nil {
			t.Fatal(err)
		}
		names := map[int64]string{}
		for _, g := range groups {
			names[g.ID] = g.Name
		}
		if names[g1] != sentinel || names[g2] != two.group {
			t.Errorf("group names after the import = %q / %q, want %q / %q", names[g1], names[g2], sentinel, two.group)
		}
	})
}

// TestImportBundleSurvivesATSIGKeyNameSwap is the swap on a third table, put
// here because all five parked columns share one code path and a swap of a
// key name is the one an operator is most likely to perform for real —
// rotating which key a pair of zones transfers under.
func TestImportBundleSurvivesATSIGKeyNameSwap(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := t.Context()
		one, two := newFixture(), newFixture()
		k1, err := s.TSIGKeys().Create(ctx, TSIGKey{Name: one.key, Algorithm: "hmac-sha256.", Secret: "c2VjcmV0"})
		if err != nil {
			t.Fatal(err)
		}
		k2, err := s.TSIGKeys().Create(ctx, TSIGKey{Name: two.key, Algorithm: "hmac-sha512.", Secret: "b3RoZXI="})
		if err != nil {
			t.Fatal(err)
		}
		b, err := s.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for i := range b.TSIGKeys {
			switch b.TSIGKeys[i].ID {
			case k1:
				b.TSIGKeys[i].Name = two.key
			case k2:
				b.TSIGKeys[i].Name = one.key
			}
		}
		if err := s.ImportBundle(ctx, b); err != nil {
			t.Fatalf("import of a bundle that swaps two TSIG key names: %v", err)
		}
		if k, ok, err := s.TSIGKeys().Get(ctx, k1); err != nil || !ok || k.Name != two.key || k.Secret != "c2VjcmV0" {
			t.Errorf("key %d after the swap = %+v (ok %v, err %v), want name %q with its own secret", k1, k, ok, err, two.key)
		}
		if k, ok, err := s.TSIGKeys().Get(ctx, k2); err != nil || !ok || k.Name != one.key || k.Secret != "b3RoZXI=" {
			t.Errorf("key %d after the swap = %+v (ok %v, err %v), want name %q with its own secret", k2, k, ok, err, one.key)
		}
	})
}

// TestLocalSettingKey pins §4.3's table. It is the one place that decides
// what never leaves an instance, and the cost of a wrong answer is a replica
// listening on the main's certificate paths or pointing at itself as its own
// peer.
func TestLocalSettingKey(t *testing.T) {
	for _, key := range []string{
		"instance.id", "serve.dot.listen", "serve.tls.cert",
		// sync.tsig_key_id among them, and it is the one written with a
		// bumping Set: the version it moves is what fetches the bundle, and
		// the row itself still stays on the main that designated it.
		"sync.peer_url", "sync.token", "sync.tsig_key_id", StatsWatermarkKey,
	} {
		if !LocalSettingKey(key) {
			t.Errorf("LocalSettingKey(%q) = false, want true — §4.3 keeps it on the instance", key)
		}
	}
	for _, key := range []string{"upstreams", "blocking.mode", "blocking.pauses", "cache.min_ttl", "instances"} {
		if LocalSettingKey(key) {
			t.Errorf("LocalSettingKey(%q) = true, want false — §4.3 syncs everything else", key)
		}
	}
}

// TestImportBundleDropsRecordsAZoneNoLongerHolds: a bundle carries zone
// definitions and never records, so an import has nothing to overwrite a
// replica's records with. That is right while the zone still holds records —
// they are the AXFR's to keep (§5) — and wrong the moment the main turns the
// zone into a forwarder or a stub, which hold none: the rows a previous
// transfer left behind would go on being served under a zone that is now
// supposed to hand every query somewhere else.
func TestImportBundleDropsRecordsAZoneNoLongerHolds(t *testing.T) {
	forEachDriverPair(t, func(t *testing.T, main, replica Store) {
		ctx := t.Context()
		f := newFixture()

		zid, err := main.Zones().AddZone(ctx, Zone{
			Name: f.zone, Type: "primary", Enabled: true,
			SOANS: "ns1." + f.zone, SOAMbox: "hostmaster." + f.zone, SOASerial: 1,
		})
		if err != nil {
			t.Fatal(err)
		}
		b, err := main.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err := replica.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}
		// What the replica's own AXFR put there, which is the only way
		// records ever reach it — the records, and the transfer state that
		// says when the next one is due.
		if _, err := replica.Zones().AddRecord(ctx, ZoneRecord{
			ZoneID: zid, Name: "www", Type: "A", TTL: 300, RData: "10.0.0.1", Enabled: true,
		}); err != nil {
			t.Fatal(err)
		}
		if err := replica.Zones().NoteRefreshed(ctx, zid, 1757580000000, 1757590000000); err != nil {
			t.Fatal(err)
		}

		z, err := main.Zones().Zone(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		z.Type, z.ForwardTo = "forwarder", "10.0.0.53:53"
		if err := main.Zones().UpdateZone(ctx, z); err != nil {
			t.Fatal(err)
		}
		b, err = main.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err := replica.ImportBundle(ctx, b); err != nil {
			t.Fatal(err)
		}

		if got, err := replica.Zones().Zone(ctx, zid); err != nil || got.Type != "forwarder" {
			t.Fatalf("the replica's zone is %+v (err %v), want a forwarder", got, err)
		}
		recs, err := replica.Zones().Records(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		if len(recs) != 0 {
			t.Fatalf("the forwarder zone still holds %d records: %+v", len(recs), recs)
		}
		// And the transfer state goes with them. If the main turns the zone
		// back into a primary, the replica has to transfer it again — with a
		// serial left standing, the comparison says it is already level and
		// the AXFR never runs; with a refreshed_at left standing, it is not
		// even due.
		z, err = replica.Zones().Zone(ctx, zid)
		if err != nil {
			t.Fatal(err)
		}
		if z.SOASerial != 0 || z.RefreshedAt != 0 {
			t.Fatalf("the forwarder zone kept its transfer state: soa_serial=%d refreshed_at=%d",
				z.SOASerial, z.RefreshedAt)
		}
	})
}

// TestBundleCarriesClassesAndPools is round two's §3.3 on the sync path:
// classes travel under the main's ids and land before any pool names one, a
// scope's pools travel inline under theirs, a class the main dropped is
// pruned, and a pool naming a class the bundle lacks refuses the bundle whole.
func TestBundleCarriesClassesAndPools(t *testing.T) {
	forEachDriverPair(t, func(t *testing.T, main, replica Store) {
		ctx := t.Context()
		f := newFixture()
		cid, err := main.DHCP().AddClass(ctx, Class{
			Name: f.group, Matchers: []string{"vendor:PXEClient", "mac:a4:cf:12"},
			ClientOptions: ClientOptions{BootFile: "ipxe.efi", Options: []GenericOption{{Code: 150, Hex: "0A"}}},
			CreatedAt:     1757800000000, ModifiedAt: 1757800000000,
		})
		if err != nil {
			t.Fatal(err)
		}
		created, err := main.DHCP().AddScope(ctx, Scope{Name: f.scope, CIDR: f.cidr(), Enabled: true, MatchClientID: true,
			Pools: []Pool{{Start: f.host(10), End: f.host(49), ClassID: cid}, {Start: f.host(60), End: f.host(99)}}})
		if err != nil {
			t.Fatal(err)
		}
		sid := created.ID
		wantClass, err := main.DHCP().Class(ctx, cid)
		if err != nil {
			t.Fatal(err)
		}
		wantScope, err := main.DHCP().Scope(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}

		b, err := main.ExportBundle(ctx)
		if err != nil {
			t.Fatal(err)
		}
		// Through JSON, as the wire carries it: the nesting is the contract.
		raw, err := json.Marshal(b)
		if err != nil {
			t.Fatal(err)
		}
		var wire Bundle
		if err := json.Unmarshal(raw, &wire); err != nil {
			t.Fatal(err)
		}
		if err := replica.ImportBundle(ctx, wire); err != nil {
			t.Fatal(err)
		}
		// created_at is the replica row's own: the upsert keeps it on a row
		// that already stands, and the shared postgres database may hold a
		// class or a scope under this id from an earlier test. Everything
		// else is the main's.
		classAsReplicaHolds := func(got Class) Class {
			w := wantClass
			w.CreatedAt = got.CreatedAt
			return w
		}
		asReplicaHolds := func(got Scope) Scope {
			w := wantScope
			w.CreatedAt = got.CreatedAt
			return w
		}
		if got, err := replica.DHCP().Class(ctx, cid); err != nil || !reflect.DeepEqual(got, classAsReplicaHolds(got)) {
			t.Errorf("class %d on the replica = %+v (err %v), want the main's %+v", cid, got, err, wantClass)
		}
		if got, err := replica.DHCP().Scope(ctx, sid); err != nil || !reflect.DeepEqual(got, asReplicaHolds(got)) {
			t.Errorf("scope %d on the replica = %+v (err %v), want the main's %+v", sid, got, err, wantScope)
		}

		// A class the replica holds and the bundle does not: the prune's.
		// Added after the first import, so the advanced sequence gives it an
		// id the main's class cannot share.
		stale, err := replica.DHCP().AddClass(ctx, Class{Name: f.group + "-stale", Matchers: []string{"mac:aa"}})
		if err != nil {
			t.Fatal(err)
		}
		// Re-applying the same bundle is what a replica does on every poll;
		// the pools, rewritten under the same ids, must not collide.
		if err := replica.ImportBundle(ctx, wire); err != nil {
			t.Fatalf("second import of the same bundle: %v", err)
		}
		if _, err := replica.DHCP().Class(ctx, stale); !errors.Is(err, ErrNotFound) {
			t.Errorf("class %d survived an import whose bundle lacked it (err %v)", stale, err)
		}
		if got, err := replica.DHCP().Scope(ctx, sid); err != nil || !reflect.DeepEqual(got, asReplicaHolds(got)) {
			t.Errorf("scope %d after the second import = %+v (err %v), want the main's %+v", sid, got, err, wantScope)
		}

		before, err := replica.Settings().ConfigVersion(ctx)
		if err != nil {
			t.Fatal(err)
		}
		broken := wire
		broken.Classes = slices.DeleteFunc(slices.Clone(wire.Classes), func(c Class) bool { return c.ID == cid })
		if err := replica.ImportBundle(ctx, broken); !errors.Is(err, ErrReference) {
			t.Errorf("a bundle whose pool names an absent class = %v, want ErrReference", err)
		}
		if after, _ := replica.Settings().ConfigVersion(ctx); after != before {
			t.Errorf("a refused bundle moved config_version %d -> %d", before, after)
		}
		if _, err := replica.DHCP().Class(ctx, cid); err != nil {
			t.Errorf("a refused bundle still pruned class %d: %v", cid, err)
		}
	})
}
