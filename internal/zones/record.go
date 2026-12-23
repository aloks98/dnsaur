package zones

import (
	"fmt"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// The rules a record has to satisfy to be written into a zone, and the diff that
// turns one set of records into another.

// maxRecordTTL is the largest TTL RFC 2181 §8 allows a record to carry: the top of a
// signed 32-bit range.
const maxRecordTTL uint32 = 2147483647

// RecordWrite is one record as its writer has it, before validation: a name in
// whatever form they had it, rdata as typed or as it came off the wire.
type RecordWrite struct {
	Name  string
	Type  string
	TTL   uint32
	RData string
	// Enabled is a pointer so "not sent" differs from "false" — the API's
	// request body carries that distinction and passes it through unchanged.
	Enabled *bool
	Comment string
}

// RecordProblem is why BuildRecord refused a record.
type RecordProblem struct {
	Msg      string
	Conflict bool
}

func (p *RecordProblem) Error() string { return p.Msg }

// invalidRecord and conflictingRecord are the two constructors, named so a
// reader of BuildRecord sees which kind of refusal each check is without
// having to decode a boolean at every call site.
func invalidRecord(format string, args ...any) error {
	return &RecordProblem{Msg: fmt.Sprintf(format, args...)}
}

func conflictingRecord(msg string) error {
	return &RecordProblem{Msg: msg, Conflict: true}
}

// RelRecordName lowercases a record name and resolves it to zoneName-relative form.
func RelRecordName(raw, zoneName string) string {
	name := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	zoneName = strings.ToLower(strings.TrimSuffix(zoneName, "."))
	if name == "" || name == zoneName {
		return apexName
	}
	// RelName strips the apex by whole labels and returns a name that is not inside
	// the zone unchanged, which is exactly the two cases this needs.
	return RelName(name, zoneName)
}

// RecordFQDN rebuilds a record's owner FQDN from its zone-relative name — the same
// "relative + apex" construction answer.go uses when it builds an owner name to hand
// to ToRR.
func RecordFQDN(zoneName, relName string) string {
	if relName == apexName {
		return zoneName
	}
	return relName + "." + zoneName
}

// Reject characters that would change the meaning of a name during zone-file export.
const forbiddenNameChars = " \t\r\n;\"()\\/"

// validRecordName reports whether name — already relative to the apex, as
// RelRecordName returns it — is one this zone can hold, serve and export.
func validRecordName(name string) bool {
	if name == apexName {
		return true
	}
	if name == "" || strings.ContainsAny(name, forbiddenNameChars) {
		return false
	}
	// A '$' only opens a directive as the first token on a line, which is
	// exactly where Render writes the name: a record called "$ttl" exports
	// as a line the parser reads as $TTL.
	if strings.HasPrefix(name, "$") {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if label == "" {
			return false
		}
	}
	_, ok := dns.IsDomainName(name)
	return ok
}

// resolvesBareAt reports whether rdata carries a standalone "@" token, the one
// spelling whose meaning depends on the origin the line is read under.
func resolvesBareAt(rdata string) bool {
	for _, f := range strings.Fields(rdata) {
		if f == "@" {
			return true
		}
	}
	return false
}

// rrForWrite resolves a standalone @ against the zone apex when parsing record data.
func rrForWrite(fqdn, apex string, rec store.ZoneRecord) (dns.RR, error) {
	if !resolvesBareAt(rec.RData) {
		return ToRR(fqdn, rec)
	}
	line := fmt.Sprintf("%s %d IN %s %s\n", dns.Fqdn(fqdn), rec.TTL, rec.Type, rec.RData)
	zp := dns.NewZoneParser(strings.NewReader(line), dns.Fqdn(apex), "")
	rr, ok := zp.Next()
	if err := zp.Err(); err != nil {
		return nil, err
	}
	if !ok || rr == nil {
		return nil, errParsesToNothing
	}
	return rr, nil
}

// BuildRecord validates w against the zone and its record set. It returns a
// RecordProblem for invalid data or a conflict with another record.
func BuildRecord(zone store.Zone, w RecordWrite, existing []store.ZoneRecord, selfID int64, hasSelf bool) (store.ZoneRecord, error) {
	name := RelRecordName(w.Name, zone.Name)
	recType := strings.ToUpper(strings.TrimSpace(w.Type))
	enabled := true
	if w.Enabled != nil {
		enabled = *w.Enabled
	}
	rec := store.ZoneRecord{
		ZoneID:  zone.ID,
		Name:    name,
		Type:    recType,
		TTL:     w.TTL,
		RData:   w.RData,
		Enabled: enabled,
		Comment: w.Comment,
	}

	// A name is not just rdata's owner: it is written at the start of a line
	// on every export and read back off one on every import, and the parser
	// tolerates far more there than survives that trip. See validRecordName.
	if !validRecordName(name) {
		return store.ZoneRecord{}, invalidRecord("name %q is not a valid record name", w.Name)
	}

	// RFC 1034 §4.1.1: a zone has exactly one SOA, and this one's lives on the zones
	// row because its serial needs managed increments.
	if recType == "SOA" {
		return store.ZoneRecord{}, invalidRecord("the SOA lives on the zone, not in its records")
	}

	if _, known := dns.StringToType[recType]; !known {
		return store.ZoneRecord{}, invalidRecord("unsupported record type %q", w.Type)
	}

	// Validation is dns.NewRR itself, via the same ToRR the resolver uses to build
	// the RR it serves.
	rr, err := rrForWrite(RecordFQDN(zone.Name, name), zone.Name, rec)
	if err != nil {
		return store.ZoneRecord{}, invalidRecord("%s", err.Error())
	}

	// Store normalized presentation data so exports and later edits preserve the
	// parsed record.
	rec.RData = RDataOf(rr)

	// An rdata that parses to nothing is not a record.
	if rec.RData == "" {
		return store.ZoneRecord{}, invalidRecord("rdata is empty: it must carry the record's value, not only a comment")
	}

	// RFC 2181 §8: reject a TTL a resolver would not read back as typed.
	if rec.TTL > maxRecordTTL {
		return store.ZoneRecord{}, invalidRecord("ttl must not exceed %d", maxRecordTTL)
	}

	// RFC 1912 §2.4: no CNAME at the zone apex.
	if name == apexName && recType == "CNAME" {
		return store.ZoneRecord{}, conflictingRecord("CNAME is not allowed at the zone apex")
	}

	for _, sib := range existing {
		if sib.Name != name || (hasSelf && sib.ID == selfID) {
			continue
		}
		// RFC 1034 §3.6.2: a CNAME must be the only record at its name, in
		// both write orders — a CNAME landing beside an existing record, or
		// a record landing beside an existing CNAME.
		if recType == "CNAME" || sib.Type == "CNAME" {
			return store.ZoneRecord{}, conflictingRecord("CNAME cannot coexist with another record at the same name")
		}
		// RFC 2181 §5.2: every RR in an RRSet (same name, same type) must
		// share one TTL, or the zone answers differently depending on which
		// row a lookup happens to read first.
		if sib.Type == recType && sib.TTL != rec.TTL {
			return store.ZoneRecord{}, conflictingRecord("records in the same RRSet must share one TTL")
		}
	}

	return rec, nil
}

// RecordChange is one record replaced in place: same name, type and rdata, different
// TTL or enabled state.
type RecordChange struct {
	From store.ZoneRecord `json:"from"`
	To   store.ZoneRecord `json:"to"`
}

// RecordDiff is what turning one set of records into another would do.
type RecordDiff struct {
	Add    []store.ZoneRecord `json:"add"`
	Change []RecordChange     `json:"change"`
	Delete []store.ZoneRecord `json:"delete"`
}

// recordIdentity is what makes two rows the same record for diffing: the RR itself.
type recordIdentity struct{ name, recType, rdata string }

// identify keys rec by its canonical RR.
func identify(zoneName string, rec store.ZoneRecord) recordIdentity {
	rdata := rec.RData
	if rr, err := ToRR(RecordFQDN(zoneName, rec.Name), rec); err == nil {
		rdata = RDataOf(rr)
	}
	return recordIdentity{name: rec.Name, recType: rec.Type, rdata: rdata}
}

// DiffRecords reports what turning existing into want would do, in the three buckets
// store.ZoneStore.ReplaceRecords applies.
func DiffRecords(zoneName string, existing, want []store.ZoneRecord) RecordDiff {
	diff := RecordDiff{
		Add:    []store.ZoneRecord{},
		Change: []RecordChange{},
		Delete: []store.ZoneRecord{},
	}

	unmatched := map[recordIdentity][]store.ZoneRecord{}
	for _, rec := range existing {
		key := identify(zoneName, rec)
		unmatched[key] = append(unmatched[key], rec)
	}

	matched := map[int64]bool{}
	for _, rec := range want {
		key := identify(zoneName, rec)
		pool := unmatched[key]
		if len(pool) == 0 {
			diff.Add = append(diff.Add, rec)
			continue
		}
		old := pool[0]
		unmatched[key] = pool[1:]
		matched[old.ID] = true

		rec.ID = old.ID
		rec.Comment = old.Comment
		if rec.TTL != old.TTL || rec.Enabled != old.Enabled {
			diff.Change = append(diff.Change, RecordChange{From: old, To: rec})
		}
	}

	// Whatever no incoming record claimed.
	for _, rec := range existing {
		if !matched[rec.ID] {
			diff.Delete = append(diff.Delete, rec)
		}
	}
	return diff
}

// DeleteIDs is the delete half of a diff in the form ReplaceRecords takes.
func (d RecordDiff) DeleteIDs() []int64 {
	ids := make([]int64, 0, len(d.Delete))
	for _, rec := range d.Delete {
		ids = append(ids, rec.ID)
	}
	return ids
}

// Updates is the change half of a diff in the form ReplaceRecords takes.
func (d RecordDiff) Updates() []store.ZoneRecord {
	recs := make([]store.ZoneRecord, 0, len(d.Change))
	for _, ch := range d.Change {
		recs = append(recs, ch.To)
	}
	return recs
}
