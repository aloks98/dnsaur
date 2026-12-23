package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/miekg/dns"
)

// apexNSTTL is the TTL given to the apex NS record every migrated zone is seeded
// with (RFC 2181 §10.1).
const apexNSTTL = 3600

// splitZone picks the apex and the relative name for a flat local_records name.
func splitZone(name string) (apex, rel string) {
	labels := strings.Split(name, ".")
	if len(labels) <= 2 {
		return name, "@"
	}
	cut := len(labels) - 2
	return strings.Join(labels[cut:], "."), strings.Join(labels[:cut], ".")
}

func hasNonLeftmostWildcard(rel string) bool {
	labels := strings.Split(rel, ".")
	for _, l := range labels[1:] {
		if l == "*" {
			return true
		}
	}
	return false
}

// maxTTL is the largest TTL RFC 2181 §8 allows (2^31 - 1).
const maxTTL uint32 = 2147483647

func clampTTL(ttl uint32) uint32 {
	if ttl > maxTTL {
		return maxTTL
	}
	return ttl
}

// maxCharacterString is the largest a single DNS character-string can be (RFC 1035
// §3.3: one length octet, so 255 bytes of payload).
const maxCharacterString = 255

// quoteCharacterString escapes one TXT segment for a DNS master file.
func quoteCharacterString(v string) string {
	var b strings.Builder
	b.Grow(len(v) + 2)
	b.WriteByte('"')
	for i := 0; i < len(v); i++ {
		switch c := v[i]; {
		case c == '"' || c == '\\':
			b.WriteByte('\\')
			b.WriteByte(c)
		case c < ' ' || c > '~':
			fmt.Fprintf(&b, "\\%03d", c)
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('"')
	return b.String()
}

// txtRData encodes a legacy TXT value as master-file presentation data. Preserve
// literal quotes and escapes through the round trip.
func txtRData(name, v string) string {
	if len(v) <= maxCharacterString {
		return quoteCharacterString(v)
	}
	slog.Warn("migrate: TXT value exceeds one 255-byte character-string; split per RFC 1035 §3.3.14 (it could not be served at all before)",
		"name", name, "bytes", len(v))
	var parts []string
	for len(v) > maxCharacterString {
		parts = append(parts, quoteCharacterString(v[:maxCharacterString]))
		v = v[maxCharacterString:]
	}
	return strings.Join(append(parts, quoteCharacterString(v)), " ")
}

// migrateRData is the value a zone_records row gets for a local_records row.
func migrateRData(r LocalRecord) string {
	if strings.EqualFold(r.Type, "TXT") {
		return txtRData(r.Name, r.Value)
	}
	return r.Value
}

// dbtx is the subset of *sql.DB and *sql.Tx that migrateLocalRecords needs.
type dbtx interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// migrateLocalRecords groups legacy records by apex and seeds each primary with an
// SOA and apex NS.
func migrateLocalRecords(ctx context.Context, db dbtx, dialect string) error {
	rows, err := db.QueryContext(ctx, `SELECT id, name, type, value, ttl FROM local_records ORDER BY id`)
	if err != nil {
		return fmt.Errorf("read local_records: %w", err)
	}
	var recs []LocalRecord
	for rows.Next() {
		var r LocalRecord
		if err := rows.Scan(&r.ID, &r.Name, &r.Type, &r.Value, &r.TTL); err != nil {
			rows.Close()
			return fmt.Errorf("scan local_records: %w", err)
		}
		recs = append(recs, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return fmt.Errorf("read local_records: %w", err)
	}
	rows.Close()

	byApex := map[string][]LocalRecord{}
	var apexOrder []string
	for _, r := range recs {
		apex, _ := splitZone(r.Name)
		if _, ok := byApex[apex]; !ok {
			apexOrder = append(apexOrder, apex)
		}
		byApex[apex] = append(byApex[apex], r)
	}

	now := time.Now().UnixMilli()
	for _, apex := range apexOrder {
		soaNS := "ns." + apex
		zoneID, err := migrateInsert(ctx, db, dialect,
			`INSERT INTO zones (name, type, enabled, soa_ns, soa_mbox, soa_serial, soa_refresh, soa_retry, soa_expire, soa_minimum, primaries, tsig_key_id, expires_at, refreshed_at, created_at, modified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			apex, "primary", true, soaNS, "hostadmin."+apex, 1, 900, 300, 604800, 900, "", 0, 0, 0, now, now,
		)
		if err != nil {
			return fmt.Errorf("create zone %q: %w", apex, err)
		}

		if _, err := migrateInsert(ctx, db, dialect,
			`INSERT INTO zone_records (zone_id, name, type, ttl, rdata, enabled, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			zoneID, "@", "NS", apexNSTTL, dns.Fqdn(soaNS), true, "",
		); err != nil {
			return fmt.Errorf("create apex NS record for zone %q: %w", apex, err)
		}

		byName := map[string][]LocalRecord{}
		var nameOrder []string
		for _, r := range byApex[apex] {
			_, rel := splitZone(r.Name)
			if _, ok := byName[rel]; !ok {
				nameOrder = append(nameOrder, rel)
			}
			byName[rel] = append(byName[rel], r)
		}

		for _, rel := range nameOrder {
			group := byName[rel]
			hasCNAME, hasOther := false, false
			for _, r := range group {
				if r.Type == "CNAME" {
					hasCNAME = true
				} else {
					hasOther = true
				}
			}
			// The zone's SOA (and, once set up, its NS) always occupies the
			// apex, even though neither is a local_records row — so a CNAME
			// there conflicts unconditionally, not only when some other
			// local_records row also names "@".
			siblingConflict := hasCNAME && hasOther
			apexCNAME := rel == "@" && hasCNAME

			if hasNonLeftmostWildcard(rel) {
				slog.Warn("migrate: asterisk is not the leftmost label; kept as a literal label, not a wildcard (RFC 4592 §2.1.1)", "name", group[0].Name)
			}

			// Drop illegal CNAMEs first, then reconcile TTLs within each
			// surviving (name, type) RRset — a dropped CNAME must not pull
			// down the TTL of the type it was illegally sharing a name with.
			var kept []LocalRecord
			for _, r := range group {
				if r.Type == "CNAME" {
					switch {
					case apexCNAME:
						slog.Warn("migrate: dropping CNAME at zone apex — SOA/NS already occupy it (RFC 1912 §2.4)", "name", r.Name)
						continue
					case siblingConflict:
						slog.Warn("migrate: dropping CNAME beside other record types at same name", "name", r.Name)
						continue
					}
				}
				kept = append(kept, r)
			}

			minTTLByType := map[string]uint32{}
			for _, r := range kept {
				ttl := clampTTL(r.TTL)
				if cur, ok := minTTLByType[r.Type]; !ok || ttl < cur {
					minTTLByType[r.Type] = ttl
				}
			}

			for _, r := range kept {
				ttl := clampTTL(r.TTL)
				if want := minTTLByType[r.Type]; want != ttl {
					slog.Warn("migrate: normalizing RRset TTL to the lowest value in the set (RFC 2181 §5.2)", "name", r.Name, "type", r.Type, "from", ttl, "to", want)
					ttl = want
				}
				if _, err := migrateInsert(ctx, db, dialect,
					`INSERT INTO zone_records (zone_id, name, type, ttl, rdata, enabled, comment) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					zoneID, rel, r.Type, ttl, migrateRData(r), true, "",
				); err != nil {
					return fmt.Errorf("add record %q: %w", r.Name, err)
				}
			}
		}
	}
	return nil
}

// migrateInsert runs an INSERT against db and returns the new row id,
// mirroring sqlStore.insert (sql.go) — duplicated in miniature rather than
// shared, because db here may be a *sql.Tx and sqlStore.db is a concrete
// *sql.DB, so sqlStore's own insert helper can't be reused directly.
func migrateInsert(ctx context.Context, db dbtx, dialect, q string, args ...any) (int64, error) {
	if dialect == "postgres" {
		var id int64
		err := db.QueryRowContext(ctx, rebind(dialect, q+" RETURNING id"), args...).Scan(&id)
		return id, err
	}
	res, err := db.ExecContext(ctx, rebind(dialect, q), args...)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// upZonesData is the goose Go migration body for version 5.
func upZonesData(ctx context.Context, tx *sql.Tx, dialect string) error {
	return migrateLocalRecords(ctx, tx, dialect)
}
