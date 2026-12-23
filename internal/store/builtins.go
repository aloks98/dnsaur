package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/miekg/dns"
)

// BuiltinZones lists localhost and selected RFC 6303 reverse zones. Leave private
// ranges available for local reverse DNS.
var BuiltinZones = []string{
	"localhost",

	// §4.2: RFC 5735/5737 IPv4 ranges not expected as source or
	// destination addresses on the public Internet.
	"0.in-addr.arpa",               // "THIS" NETWORK
	"127.in-addr.arpa",             // Loopback NETWORK
	"254.169.in-addr.arpa",         // LINK LOCAL
	"2.0.192.in-addr.arpa",         // TEST-NET-1
	"100.51.198.in-addr.arpa",      // TEST-NET-2
	"113.0.203.in-addr.arpa",       // TEST-NET-3
	"255.255.255.255.in-addr.arpa", // BROADCAST

	"0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa", // ::
	"1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa", // ::1

	// §4.4 (IPv6 locally-assigned local addresses, d.f.ip6.arpa) is
	// deliberately not here — see the exclusion list in the doc comment
	// above: fd00::/8 is ULA, a homelab's own IPv6 LAN space.

	// §4.5: IPv6 link-local addresses (RFC 4291 §2.5.6), four zones —
	// fe80::/10 leaves two bits free within this label's nibble, which
	// gives it four possible hex values (8-b), and the RFC lists all four
	// individually rather than one zone per possible boundary.
	"8.e.f.ip6.arpa",
	"9.e.f.ip6.arpa",
	"a.e.f.ip6.arpa",
	"b.e.f.ip6.arpa",

	// §4.6: the RFC 3849 IPv6 documentation prefix (2001:db8::/32).
	"8.b.d.0.1.0.0.2.ip6.arpa",
}

type builtinZoneRecord struct {
	Zone  string // one of BuiltinZones
	Name  string
	Type  string
	RData string
}

// builtinRecords provides the records for built-in zones with explicit answers.
var builtinRecords = []builtinZoneRecord{
	{Zone: "localhost", Name: "@", Type: "A", RData: "127.0.0.1"},
	{Zone: "localhost", Name: "@", Type: "AAAA", RData: "::1"},
	{Zone: "127.in-addr.arpa", Name: "1.0.0", Type: "PTR", RData: "localhost."},
	{Zone: "1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa", Name: "@", Type: "PTR", RData: "localhost."},
}

// upBuiltinZones is the goose Go migration body for version 7 — the only migration
// this package registers.
func upBuiltinZones(ctx context.Context, tx *sql.Tx, dialect string) error {
	return seedBuiltinZones(ctx, tx, dialect)
}

// seedBuiltinZones creates missing built-in zones without replacing user-owned
// zones.
func seedBuiltinZones(ctx context.Context, db dbtx, dialect string) error {
	for _, name := range BuiltinZones {
		var id int64
		err := db.QueryRowContext(ctx, rebind(dialect, `SELECT id FROM zones WHERE name = ?`), name).Scan(&id)
		if err == nil {
			continue // a zone of this name already exists — leave it alone.
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check existing zone %q: %w", name, err)
		}

		now := time.Now().UnixMilli()
		soaNS := "ns." + name
		zoneID, err := migrateInsert(ctx, db, dialect,
			`INSERT INTO zones (name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_refresh, soa_retry, soa_expire, soa_minimum, soa_ttl, primaries, tsig_key_id, expires_at, refreshed_at, created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			// Mark built-ins internal so the API can protect them from writes.
			// Keep SOA defaults in sync with handleZoneCreate.
			name, "internal", true, soaNS, "hostadmin."+name, 1, 900, 300, 604800, 900, 900, "", 0, 0, 0, now, now,
		)
		if err != nil {
			return fmt.Errorf("create built-in zone %q: %w", name, err)
		}

		// All zone creation paths must add an apex NS record (RFC 2181 §10.1).
		if _, err := migrateInsert(ctx, db, dialect,
			`INSERT INTO zone_records (zone_id, name, type, ttl, rdata, enabled, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			zoneID, "@", "NS", apexNSTTL, dns.Fqdn(soaNS), true, "",
		); err != nil {
			return fmt.Errorf("create apex NS record for built-in zone %q: %w", name, err)
		}
	}
	return seedBuiltinZoneRecords(ctx, db, dialect)
}

// seedBuiltinZoneRecords inserts each builtinRecords entry that doesn't already
// exist at its (zone, name, type) — the record-level twin of seedBuiltinZones's
// zone-level existence check.
func seedBuiltinZoneRecords(ctx context.Context, db dbtx, dialect string) error {
	for _, rec := range builtinRecords {
		var zoneID int64
		var zoneType string
		err := db.QueryRowContext(ctx, rebind(dialect, `SELECT id, type FROM zones WHERE name = ?`), rec.Zone).Scan(&zoneID, &zoneType)
		if errors.Is(err, sql.ErrNoRows) {
			// The zone itself hasn't been seeded (shouldn't happen when
			// called from seedBuiltinZones, but a missing zone means there
			// is nothing to add a record to either way).
			continue
		}
		if err != nil {
			return fmt.Errorf("find built-in zone %q: %w", rec.Zone, err)
		}
		if zoneType != "internal" {
			continue // a user's own zone by this name — not ours to touch.
		}

		var existingID int64
		err = db.QueryRowContext(ctx, rebind(dialect, `SELECT id FROM zone_records WHERE zone_id = ? AND name = ? AND type = ?`), zoneID, rec.Name, rec.Type).Scan(&existingID)
		if err == nil {
			continue // already present — leave it alone.
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check existing record %s %s %s: %w", rec.Zone, rec.Name, rec.Type, err)
		}

		if _, err := migrateInsert(ctx, db, dialect,
			`INSERT INTO zone_records (zone_id, name, type, ttl, rdata, enabled, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			zoneID, rec.Name, rec.Type, apexNSTTL, rec.RData, true, "",
		); err != nil {
			return fmt.Errorf("add built-in record %s %s %s: %w", rec.Zone, rec.Name, rec.Type, err)
		}
	}
	return nil
}
