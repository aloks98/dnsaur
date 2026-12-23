package store

import (
	"context"
	"database/sql"
	"io/fs"
	"path/filepath"
	"slices"
	"testing"

	"github.com/pressly/goose/v3"
)

func TestBuiltinZonesIsTheRFC6303Set(t *testing.T) {
	want := []string{
		"localhost",

		// RFC 6303 §4.2.
		"0.in-addr.arpa",
		"127.in-addr.arpa",
		"254.169.in-addr.arpa",
		"2.0.192.in-addr.arpa",
		"100.51.198.in-addr.arpa",
		"113.0.203.in-addr.arpa",
		"255.255.255.255.in-addr.arpa",

		// RFC 6303 §4.3 — ::, then ::1, one nibble per label, reversed
		// (RFC 3596 §2.5).
		"0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",
		"1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",

		// RFC 6303 §4.5.
		"8.e.f.ip6.arpa",
		"9.e.f.ip6.arpa",
		"a.e.f.ip6.arpa",
		"b.e.f.ip6.arpa",

		// RFC 6303 §4.6.
		"8.b.d.0.1.0.0.2.ip6.arpa",
	}
	if len(BuiltinZones) != len(want) {
		t.Fatalf("BuiltinZones has %d zones, want %d: %q", len(BuiltinZones), len(want), BuiltinZones)
	}
	if !slices.Equal(BuiltinZones, want) {
		t.Errorf("BuiltinZones = %q, want %q", BuiltinZones, want)
	}
}

func TestBuiltinZonesSeeded(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zs, err := s.Zones().Zones(ctx)
		if err != nil {
			t.Fatalf("Zones: %v", err)
		}
		got := map[string]Zone{}
		for _, z := range zs {
			got[z.Name] = z
		}
		for _, name := range BuiltinZones {
			z, ok := got[name]
			if !ok {
				t.Errorf("built-in zone %q was not seeded", name)
				continue
			}
			if z.Type != "internal" {
				t.Errorf("%s type = %q, want internal", name, z.Type)
			}
			if !z.Enabled {
				t.Errorf("%s is disabled; a built-in that does not answer is worse than none", name)
			}
			recs, _ := s.Zones().Records(ctx, z.ID)
			var hasNS bool
			for _, r := range recs {
				if r.Name == "@" && r.Type == "NS" {
					hasNS = true
				}
			}
			if !hasNS {
				t.Errorf("%s has no apex NS record (RFC 2181 §10.1)", name)
			}
		}
	})
}

// RFC 6303 lists the RFC 1918 reverse ranges too, and d.f.ip6.arpa — fd00::/8, IPv6
// ULA, the RFC 1918 of IPv6.
func TestPrivateReverseZonesNotSeeded(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		zs, _ := s.Zones().Zones(context.Background())
		for _, z := range zs {
			for _, banned := range []string{"10.in-addr.arpa", "168.192.in-addr.arpa", "16.172.in-addr.arpa", "d.f.ip6.arpa"} {
				if z.Name == banned {
					t.Errorf("seeded %q — this blocks the user's own PTR records", banned)
				}
			}
		}
	})
}

func TestBuiltinZonesSeededExactlyOnce(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		zs, _ := s.Zones().Zones(context.Background())
		seen := map[string]int{}
		for _, z := range zs {
			seen[z.Name]++
		}
		for _, name := range BuiltinZones {
			if seen[name] > 1 {
				t.Errorf("%s seeded %d times", name, seen[name])
			}
		}
	})
}

func TestBuiltinSeedSkipsPreexistingZone(t *testing.T) {
	ctx := context.Background()
	dsn := filepath.Join(t.TempDir(), "preexisting.db")

	raw, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := fs.Sub(migrationsFS, "migrations/sqlite")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := goose.NewProvider(goose.DialectSQLite3, raw, sub, goose.WithGoMigrations(
		goose.NewGoMigration(5, &goose.GoFunc{RunTx: func(ctx context.Context, tx *sql.Tx) error {
			return upZonesData(ctx, tx, "sqlite")
		}}, nil),
	))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 6); err != nil {
		t.Fatalf("legacy migrate: %v", err)
	}
	if _, err := raw.ExecContext(ctx,
		`INSERT INTO zones (name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_ttl) VALUES ('localhost', 'primary', 1, 'ns.mine.test', 'me.mine.test', 42, 111)`); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(ctx, "sqlite", dsn)
	if err != nil {
		t.Fatalf("upgrade with a pre-existing localhost zone failed: %v", err)
	}
	defer func() { _ = s.Close() }()

	zs, err := s.Zones().Zones(ctx)
	if err != nil {
		t.Fatalf("reading zones after upgrade: %v", err)
	}
	var localhosts []Zone
	for _, z := range zs {
		if z.Name == "localhost" {
			localhosts = append(localhosts, z)
		}
	}
	if len(localhosts) != 1 {
		t.Fatalf("got %d zones named localhost, want exactly 1: %+v", len(localhosts), localhosts)
	}
	// The pre-existing row must win untouched, not be overwritten by the
	// seed's generated defaults.
	if localhosts[0].SOANS != "ns.mine.test" || localhosts[0].SOASerial != 42 || localhosts[0].Type != "primary" {
		t.Errorf("pre-existing localhost was overwritten by the seed instead of skipped: %+v", localhosts[0])
	}
}

func TestBuiltinZoneRecordsIsTheRFC6303Content(t *testing.T) {
	want := []builtinZoneRecord{
		{Zone: "localhost", Name: "@", Type: "A", RData: "127.0.0.1"},
		{Zone: "localhost", Name: "@", Type: "AAAA", RData: "::1"},
		// RFC 6303 §4.2.
		{Zone: "127.in-addr.arpa", Name: "1.0.0", Type: "PTR", RData: "localhost."},
		{Zone: "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa", Name: "@", Type: "PTR", RData: "localhost."},
	}
	if !slices.Equal(builtinRecords, want) {
		t.Errorf("builtinRecords = %+v, want %+v", builtinRecords, want)
	}
}

func TestBuiltinZoneRecordsSeeded(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zs, err := s.Zones().Zones(ctx)
		if err != nil {
			t.Fatalf("Zones: %v", err)
		}
		byName := map[string]Zone{}
		for _, z := range zs {
			byName[z.Name] = z
		}

		cases := []struct {
			zone string
			want []ZoneRecord
		}{
			{
				zone: "localhost",
				want: []ZoneRecord{
					{Name: "@", Type: "A", RData: "127.0.0.1"},
					{Name: "@", Type: "AAAA", RData: "::1"},
				},
			},
			{
				zone: "127.in-addr.arpa",
				want: []ZoneRecord{
					{Name: "1.0.0", Type: "PTR", RData: "localhost."},
				},
			},
			{
				zone: "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",
				want: []ZoneRecord{
					{Name: "@", Type: "PTR", RData: "localhost."},
				},
			},
		}

		for _, c := range cases {
			z, ok := byName[c.zone]
			if !ok {
				t.Fatalf("built-in zone %q was not seeded", c.zone)
			}
			recs, err := s.Zones().Records(ctx, z.ID)
			if err != nil {
				t.Fatalf("Records(%s): %v", c.zone, err)
			}
			var got []ZoneRecord
			for _, r := range recs {
				if r.Name == "@" && r.Type == "NS" {
					continue // the apex NS every built-in zone gets — not content.
				}
				got = append(got, ZoneRecord{Name: r.Name, Type: r.Type, RData: r.RData})
			}
			if len(got) != len(c.want) {
				t.Fatalf("%s non-NS records = %+v, want exactly %+v", c.zone, got, c.want)
			}
			for _, w := range c.want {
				var found bool
				for _, g := range got {
					if g == w {
						found = true
					}
				}
				if !found {
					t.Errorf("%s missing record %+v; got %+v", c.zone, w, got)
				}
			}
		}
	})
}

func TestEmptyReverseZonesStayEmpty(t *testing.T) {
	empty := []string{
		"0.in-addr.arpa",
		"254.169.in-addr.arpa",
		"2.0.192.in-addr.arpa",
		"100.51.198.in-addr.arpa",
		"113.0.203.in-addr.arpa",
		"255.255.255.255.in-addr.arpa",
		"0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa",
		"8.e.f.ip6.arpa",
		"9.e.f.ip6.arpa",
		"a.e.f.ip6.arpa",
		"b.e.f.ip6.arpa",
		"8.b.d.0.1.0.0.2.ip6.arpa",
	}
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		zs, err := s.Zones().Zones(ctx)
		if err != nil {
			t.Fatalf("Zones: %v", err)
		}
		byName := map[string]Zone{}
		for _, z := range zs {
			byName[z.Name] = z
		}
		for _, name := range empty {
			z, ok := byName[name]
			if !ok {
				t.Fatalf("built-in zone %q was not seeded", name)
			}
			recs, err := s.Zones().Records(ctx, z.ID)
			if err != nil {
				t.Fatalf("Records(%s): %v", name, err)
			}
			if len(recs) != 1 || recs[0].Name != "@" || recs[0].Type != "NS" {
				t.Errorf("%s records = %+v, want exactly the apex NS", name, recs)
			}
		}
	})
}

func TestSeedBuiltinZoneRecordsIdempotent(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss, ok := s.(*sqlStore)
		if !ok {
			t.Fatalf("Store is not *sqlStore: %T", s)
		}

		if err := seedBuiltinZoneRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("seedBuiltinZoneRecords (rerun): %v", err)
		}

		zs, err := s.Zones().Zones(ctx)
		if err != nil {
			t.Fatalf("Zones: %v", err)
		}
		byName := map[string]Zone{}
		for _, z := range zs {
			byName[z.Name] = z
		}
		for _, rec := range builtinRecords {
			z, ok := byName[rec.Zone]
			if !ok {
				t.Fatalf("built-in zone %q was not seeded", rec.Zone)
			}
			recs, err := s.Zones().Records(ctx, z.ID)
			if err != nil {
				t.Fatalf("Records(%s): %v", rec.Zone, err)
			}
			var n int
			for _, r := range recs {
				if r.Name == rec.Name && r.Type == rec.Type {
					n++
				}
			}
			if n != 1 {
				t.Errorf("%s %s %s appears %d times after a second seed pass, want 1", rec.Zone, rec.Name, rec.Type, n)
			}
		}
	})
}

func TestBuiltinZoneRecordsSkipPreexistingZone(t *testing.T) {
	ctx := context.Background()
	dsn := filepath.Join(t.TempDir(), "preexisting-localhost-records.db")

	raw, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	sub, err := fs.Sub(migrationsFS, "migrations/sqlite")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := goose.NewProvider(goose.DialectSQLite3, raw, sub, goose.WithGoMigrations(
		goose.NewGoMigration(5, &goose.GoFunc{RunTx: func(ctx context.Context, tx *sql.Tx) error {
			return upZonesData(ctx, tx, "sqlite")
		}}, nil),
	))
	if err != nil {
		t.Fatal(err)
	}
	// Stop one migration short of 7, same staging as
	// TestBuiltinSeedSkipsPreexistingZone.
	if _, err := provider.UpTo(ctx, 6); err != nil {
		t.Fatalf("legacy migrate: %v", err)
	}
	if _, err := raw.ExecContext(ctx,
		`INSERT INTO zones (name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_ttl) VALUES ('localhost', 'primary', 1, 'ns.mine.test', 'me.mine.test', 42, 111)`); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(ctx, "sqlite", dsn)
	if err != nil {
		t.Fatalf("upgrade with a pre-existing localhost zone failed: %v", err)
	}
	defer func() { _ = s.Close() }()

	zs, err := s.Zones().Zones(ctx)
	if err != nil {
		t.Fatalf("reading zones after upgrade: %v", err)
	}
	var localhost *Zone
	for i := range zs {
		if zs[i].Name == "localhost" {
			localhost = &zs[i]
		}
	}
	if localhost == nil {
		t.Fatalf("localhost zone missing after upgrade")
	}
	if localhost.Type != "primary" {
		t.Fatalf("localhost zone type = %q, want primary — it must still be the user's own zone, not a replacement", localhost.Type)
	}
	recs, err := s.Zones().Records(ctx, localhost.ID)
	if err != nil {
		t.Fatalf("Records: %v", err)
	}
	if len(recs) != 0 {
		t.Errorf("hand-created localhost zone gained records from the built-in seed: %+v", recs)
	}
}
