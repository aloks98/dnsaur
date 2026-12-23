package store

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"reflect"
	"strings"
	"testing"

	"github.com/miekg/dns"
)

func captureLog(t *testing.T, fn func()) string {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	defer slog.SetDefault(prev)
	fn()
	return buf.String()
}

func TestSplitZone(t *testing.T) {
	for _, tc := range []struct{ in, apex, rel string }{
		{"bifrost.e412.in", "e412.in", "bifrost"},
		{"*.nexus.e412.in", "e412.in", "*.nexus"},
		{"nas.home.lan", "home.lan", "nas"},
		{"e412.in", "e412.in", "@"},
		{"localhost", "localhost", "@"},
	} {
		apex, rel := splitZone(tc.in)
		if apex != tc.apex || rel != tc.rel {
			t.Errorf("splitZone(%q) = %q,%q; want %q,%q", tc.in, apex, rel, tc.apex, tc.rel)
		}
	}
}

func TestClampTTL(t *testing.T) {
	for _, tc := range []struct {
		in, want uint32
	}{
		{300, 300},
		{maxTTL, maxTTL},
		{maxTTL + 1, maxTTL},
		{4294967295, maxTTL}, // uint32 max
	} {
		if got := clampTTL(tc.in); got != tc.want {
			t.Errorf("clampTTL(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func seedLocalRecords(t *testing.T, s Store, recs []LocalRecord) {
	t.Helper()
	ss := s.(*sqlStore)
	ctx := context.Background()
	for _, r := range recs {
		if _, err := ss.insert(ctx, `INSERT INTO local_records (name, type, value, ttl) VALUES (?, ?, ?, ?)`,
			r.Name, r.Type, r.Value, r.TTL); err != nil {
			t.Fatalf("seedLocalRecords: %v", err)
		}
	}
}

func resetZoneMigrationTables(t *testing.T, s Store) *sqlStore {
	t.Helper()
	ss := s.(*sqlStore)
	ctx := context.Background()
	for _, table := range []string{"zone_records", "zones", "local_records"} {
		if _, err := ss.db.ExecContext(ctx, ss.q(`DELETE FROM `+table)); err != nil {
			t.Fatalf("cleanup %s: %v", table, err)
		}
	}
	return ss
}

func withoutApexNS(recs []ZoneRecord) []ZoneRecord {
	out := make([]ZoneRecord, 0, len(recs))
	for _, r := range recs {
		if r.Name == "@" && r.Type == "NS" {
			continue
		}
		out = append(out, r)
	}
	return out
}

func TestMigrateLocalRecordsToZones(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		// Seed the pre-zone table directly: the migration is what we're
		// testing, so it must not depend on the store API that replaces it.
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "bifrost.e412.in", Type: "A", Value: "57.129.69.158", TTL: 3600},
			{Name: "*.nexus.e412.in", Type: "A", Value: "192.168.160.200", TTL: 3600},
			{Name: "nas.home.lan", Type: "A", Value: "192.168.1.5", TTL: 300},
		})
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		if len(zones) != 2 {
			t.Fatalf("got %d zones, want 2 (e412.in, home.lan): %+v", len(zones), zones)
		}
		byName := map[string]Zone{}
		for _, z := range zones {
			byName[z.Name] = z
		}
		e412, ok := byName["e412.in"]
		if !ok {
			t.Fatalf("no e412.in zone in %+v", zones)
		}
		// A generated SOA is what makes the zone answerable at all: without it
		// there is no MINIMUM to put in an NXDOMAIN's AUTHORITY section.
		if e412.SOAMbox != "hostadmin.e412.in" || e412.SOASerial != 1 {
			t.Errorf("SOA = %q/%d, want hostadmin.e412.in/1", e412.SOAMbox, e412.SOASerial)
		}
		recs, _ := s.Zones().Records(ctx, e412.ID)
		got := map[string]string{}
		for _, r := range withoutApexNS(recs) {
			got[r.Name] = r.RData
		}
		want := map[string]string{"bifrost": "57.129.69.158", "*.nexus": "192.168.160.200"}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("records = %v, want %v", got, want)
		}
	})
}

// A CNAME beside another type at the same name was legal in local_records and is
// illegal in a zone (RFC 1034 3.6.2).
func TestMigrateDropsConflictingCNAME(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "www.e412.in", Type: "A", Value: "192.168.1.9", TTL: 300},
			{Name: "www.e412.in", Type: "CNAME", Value: "bifrost.e412.in", TTL: 300},
		})
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		rawRecs, _ := s.Zones().Records(ctx, zones[0].ID)
		recs := withoutApexNS(rawRecs)
		if len(recs) != 1 || recs[0].Type != "A" {
			t.Fatalf("records = %+v; want only the A (CNAME dropped)", recs)
		}
	})
}

func TestMigrateDropsApexCNAME(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "e412.in", Type: "CNAME", Value: "bifrost.e412.in", TTL: 300},
		})
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		if len(zones) != 1 {
			t.Fatalf("got %d zones, want 1: %+v", len(zones), zones)
		}
		rawRecs, _ := s.Zones().Records(ctx, zones[0].ID)
		recs := withoutApexNS(rawRecs)
		if len(recs) != 0 {
			t.Fatalf("records = %+v; want none besides the automatic apex NS (apex CNAME dropped)", recs)
		}
	})
}

func TestMigrateNormalizesRRSetTTLToLowest(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "www.e412.in", Type: "A", Value: "192.168.1.1", TTL: 300},
			{Name: "www.e412.in", Type: "A", Value: "192.168.1.2", TTL: 600},
		})
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		rawRecs, _ := s.Zones().Records(ctx, zones[0].ID)
		recs := withoutApexNS(rawRecs)
		if len(recs) != 2 {
			t.Fatalf("records = %+v; want 2 (both kept)", recs)
		}
		for _, r := range recs {
			if r.TTL != 300 {
				t.Errorf("record %+v TTL = %d, want 300 (lowest in the set)", r, r.TTL)
			}
		}
	})
}

func TestMigrateKeepsNonLeftmostWildcardAsLiteral(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "a.*.e412.in", Type: "A", Value: "192.168.1.1", TTL: 300},
		})
		logOutput := captureLog(t, func() {
			if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
				t.Fatalf("migrateLocalRecords: %v", err)
			}
		})
		zones, _ := s.Zones().Zones(ctx)
		rawRecs, _ := s.Zones().Records(ctx, zones[0].ID)
		recs := withoutApexNS(rawRecs)
		if len(recs) != 1 || recs[0].Name != "a.*" {
			t.Fatalf("records = %+v; want one record named %q (kept as a literal label)", recs, "a.*")
		}
		if !strings.Contains(logOutput, "not the leftmost label") || !strings.Contains(logOutput, "a.*.e412.in") {
			t.Errorf("log = %q; want a WARN naming a.*.e412.in as a non-leftmost asterisk", logOutput)
		}
	})
}

func TestMigrateCreatesApexNSRecord(t *testing.T) {
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "bifrost.e412.in", Type: "A", Value: "57.129.69.158", TTL: 3600},
			{Name: "nas.home.lan", Type: "A", Value: "192.168.1.5", TTL: 300},
		})
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		if len(zones) != 2 {
			t.Fatalf("got %d zones, want 2: %+v", len(zones), zones)
		}
		for _, z := range zones {
			recs, _ := s.Zones().Records(ctx, z.ID)
			var ns *ZoneRecord
			for i := range recs {
				if recs[i].Name == "@" && recs[i].Type == "NS" {
					ns = &recs[i]
					break
				}
			}
			if ns == nil {
				t.Fatalf("zone %q has no apex NS record: %+v", z.Name, recs)
			}
			if want := "ns." + z.Name + "."; ns.RData != want {
				t.Errorf("zone %q apex NS RData = %q, want %q", z.Name, ns.RData, want)
			}
			if ns.TTL != apexNSTTL {
				t.Errorf("zone %q apex NS TTL = %d, want %d", z.Name, ns.TTL, apexNSTTL)
			}
		}
	})
}

// txtWireStrings returns the character-strings a stored TXT rdata actually puts on
// the wire.
func txtWireStrings(t *testing.T, rdata string) []string {
	t.Helper()
	rr, err := dns.NewRR(fmt.Sprintf("x.example. 300 IN TXT %s", rdata))
	if err != nil {
		t.Fatalf("rdata %q does not parse — the record would be unservable and the name would answer NODATA: %v", rdata, err)
	}
	buf := make([]byte, 65535)
	end, err := dns.PackRR(rr, buf, 0, nil, false)
	if err != nil {
		t.Fatalf("rdata %q does not pack: %v", rdata, err)
	}
	_, off, err := dns.UnpackDomainName(buf[:end], 0)
	if err != nil {
		t.Fatalf("unpack owner name: %v", err)
	}
	off += 2 + 2 + 4 // type, class, ttl
	rdlen := int(buf[off])<<8 | int(buf[off+1])
	off += 2
	var out []string
	for stop := off + rdlen; off < stop; {
		n := int(buf[off])
		off++
		out = append(out, string(buf[off:off+n]))
		off += n
	}
	return out
}

// TXT is the one type whose local_records value is not already valid presentation
// format, and the migration is where the two languages meet.
func TestMigrateTXTValuesSurviveIntact(t *testing.T) {
	const dkim = "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDd7Fn"
	cases := []struct {
		rel   string
		value string
		want  []string
	}{
		// Semicolon: without quoting this parses to ["v=DKIM1"].
		{"dkim._domainkey", dkim, []string{dkim}},
		// Spaces: without quoting this parses to ["v=spf1","a","~all"].
		{"spf", "v=spf1 a ~all", []string{"v=spf1 a ~all"}},
		// Embedded quote: without quoting this does not parse at all.
		{"verify", `token="abc123"`, []string{`token="abc123"`}},
	}

	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seed := make([]LocalRecord, 0, len(cases))
		for _, tc := range cases {
			seed = append(seed, LocalRecord{Name: tc.rel + ".e412.in", Type: "TXT", Value: tc.value, TTL: 300})
		}
		seedLocalRecords(t, s, seed)
		if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
			t.Fatalf("migrateLocalRecords: %v", err)
		}
		zones, _ := s.Zones().Zones(ctx)
		if len(zones) != 1 {
			t.Fatalf("got %d zones, want 1: %+v", len(zones), zones)
		}
		recs, _ := s.Zones().Records(ctx, zones[0].ID)
		byName := map[string]ZoneRecord{}
		for _, r := range withoutApexNS(recs) {
			byName[r.Name] = r
		}
		for _, tc := range cases {
			r, ok := byName[tc.rel]
			if !ok {
				t.Errorf("no record %q survived the migration: %+v", tc.rel, recs)
				continue
			}
			got := txtWireStrings(t, r.RData)
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("%s: wire character-strings = %q, want %q (stored rdata %q)", tc.rel, got, tc.want, r.RData)
			}
		}
	})
}

// A TXT value longer than one character-string (255 bytes, RFC 1035 §3.3) — a
// 2048-bit DKIM key is the everyday example — is split at 255-byte boundaries per
// §3.3.14, which the consumer concatenates back.
func TestMigrateTXTSplitsOverlongValue(t *testing.T) {
	value := "v=DKIM1; k=rsa; p=" + strings.Repeat("A", 400)
	forEachDriver(t, func(t *testing.T, s Store) {
		ctx := context.Background()
		ss := resetZoneMigrationTables(t, s)
		seedLocalRecords(t, s, []LocalRecord{
			{Name: "big._domainkey.e412.in", Type: "TXT", Value: value, TTL: 300},
		})
		logOutput := captureLog(t, func() {
			if err := migrateLocalRecords(ctx, ss.db, ss.dialect); err != nil {
				t.Fatalf("migrateLocalRecords: %v", err)
			}
		})
		zones, _ := s.Zones().Zones(ctx)
		recs, _ := s.Zones().Records(ctx, zones[0].ID)
		kept := withoutApexNS(recs)
		if len(kept) != 1 {
			t.Fatalf("records = %+v, want 1", kept)
		}
		got := txtWireStrings(t, kept[0].RData)
		if len(got) != 2 {
			t.Errorf("got %d character-strings, want 2 (255 + remainder)", len(got))
		}
		for i, s := range got {
			if len(s) > maxCharacterString {
				t.Errorf("character-string %d is %d bytes, over the %d-byte limit", i, len(s), maxCharacterString)
			}
		}
		if joined := strings.Join(got, ""); joined != value {
			t.Errorf("concatenated value = %q, want %q", joined, value)
		}
		if !strings.Contains(logOutput, "255-byte character-string") || !strings.Contains(logOutput, "big._domainkey.e412.in") {
			t.Errorf("log = %q; want a WARN naming big._domainkey.e412.in as split", logOutput)
		}
	})
}

func TestQuoteCharacterStringRoundTrips(t *testing.T) {
	allBytes := make([]byte, 256)
	for i := range allBytes {
		allBytes[i] = byte(i)
	}
	for _, v := range []string{
		"",
		"v=spf1 a ~all",
		"v=DKIM1; k=rsa; p=abc",
		`he said "hi"`,
		`c:\path\to`,
		`trailing\`,
		`"`,
		"tab\there",
		"line\nbreak",
		"héllo wörld",
		strings.Repeat("a", maxCharacterString),
		string(allBytes[:maxCharacterString]),
	} {
		got := txtWireStrings(t, quoteCharacterString(v))
		if len(got) != 1 || got[0] != v {
			t.Errorf("quoteCharacterString(%q) -> %q, want exactly one string equal to the input", v, got)
		}
	}
}
