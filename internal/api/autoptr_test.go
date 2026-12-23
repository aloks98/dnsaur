package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/store"
)

// snapshotReloader records what each zone reload would have served.
type snapshotReloader struct {
	*fakeReloader
	store store.Store

	mu   sync.Mutex
	last map[int64][]store.ZoneRecord
}

func (sr *snapshotReloader) ReloadZones(ctx context.Context) error {
	recs, err := sr.store.Zones().AllRecords(ctx)
	if err != nil {
		return err
	}
	sr.mu.Lock()
	sr.last = recs
	sr.mu.Unlock()
	return sr.fakeReloader.ReloadZones(ctx)
}

// servedPTRs is the PTR names the most recent reload would serve for zoneID.
func (sr *snapshotReloader) servedPTRs(zoneID int64) []string {
	sr.mu.Lock()
	defer sr.mu.Unlock()
	var out []string
	for _, r := range sr.last[zoneID] {
		if r.Type == ptrType {
			out = append(out, r.Name)
		}
	}
	return out
}

// captureReloads swaps in a reloader that snapshots the store on every zone reload.
func (ts *zoneTestServer) captureReloads() *snapshotReloader {
	sr := &snapshotReloader{fakeReloader: ts.rl, store: ts.store}
	ts.srv.deps.Reloader = sr
	return sr
}

func TestAutoPTRIsServedByTheSameRequestsReload(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	snap := srv.captureReloads()
	path := fmt.Sprintf("/api/v1/zones/%d/records", fwd)

	rid := srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	if got := snap.servedPTRs(rev); len(got) != 1 || got[0] != "10" {
		t.Fatalf("create: reload served PTRs %v, want [10] — the PTR was written after the reload", got)
	}

	srv.do(t, "PUT", fmt.Sprintf("%s/%d", path, rid),
		`{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.11"}`)
	if got := snap.servedPTRs(rev); len(got) != 1 || got[0] != "11" {
		t.Fatalf("update: reload served PTRs %v, want [11] — the move landed after the reload", got)
	}

	srv.do(t, "DELETE", fmt.Sprintf("%s/%d", path, rid), "")
	if got := snap.servedPTRs(rev); len(got) != 0 {
		t.Fatalf("delete: reload served PTRs %v, want none — the removal landed after the reload", got)
	}
}

func TestAutoPTRCreatesRecord(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")

	srv.do(t, "POST", fmt.Sprintf("/api/v1/zones/%d/records", fwd),
		`{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].Name != "10" || ptr[0].RData != "bifrost.e412.in." {
		t.Fatalf("PTR = %+v; want one at \"10\" pointing to bifrost.e412.in.", ptr)
	}
}

func TestAutoPTRCreatesRecordForAAAA(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "d.f.ip6.arpa")

	srv.createRecord(t, fwd, `{"name":"bifrost","type":"AAAA","ttl":300,"rdata":"fd00::28"}`)

	want := "8.2.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0"
	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].Name != want || ptr[0].RData != "bifrost.e412.in." {
		t.Fatalf("PTR = %+v; want one at %q pointing to bifrost.e412.in.", ptr, want)
	}
}

func TestAutoPTRSkippedWithoutReverseZone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rec := srv.do(t, "POST", fmt.Sprintf("/api/v1/zones/%d/records", fwd),
		`{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	// The forward write must still succeed — a missing reverse zone is not
	// an error, and auto-PTR must never create one.
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", rec.Code)
	}
	for _, z := range srv.allZones(t) {
		if z.Type == "internal" {
			continue
		}
		if strings.HasSuffix(z.Name, ".arpa") {
			t.Fatalf("auto-PTR created zone %q", z.Name)
		}
	}
}

// The built-ins are type "internal", which every other write path refuses with a 409
// — an automatic write must not be the one exception.
func TestAutoPTRSkipsInternalZone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")

	// Deliberately not 127.0.0.1: it reverses to "1.0.0", the exact name the RFC
	// 6303 §4 built-in PTR (store.builtinRecords) already occupies in this zone.
	srv.createRecord(t, fwd, `{"name":"local","type":"A","ttl":300,"rdata":"127.0.0.53"}`)

	rev := srv.zoneIDByName(t, "127.in-addr.arpa")
	for _, p := range srv.recordsByType(t, rev, "PTR") {
		if p.Name == "53.0.0" {
			t.Fatalf("auto-PTR wrote into the internal zone: %+v", p)
		}
	}
}

func TestAutoPTRSkipsDisabledRecord(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")

	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10","enabled":false}`)

	if ptr := srv.recordsByType(t, rev, "PTR"); len(ptr) != 0 {
		t.Fatalf("PTR = %+v; want none for a disabled A record", ptr)
	}
}

// RFC 1034 §3.6.2: a CNAME must be the only record at its name.
func TestAutoPTRLeavesCNAMEAlone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, rev, `{"name":"10","type":"CNAME","ttl":300,"rdata":"10.sub.150.168.192.in-addr.arpa."}`)

	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	if ptr := srv.recordsByType(t, rev, "PTR"); len(ptr) != 0 {
		t.Fatalf("PTR = %+v; want none beside a CNAME", ptr)
	}
	cname := srv.recordsByType(t, rev, "CNAME")
	if len(cname) != 1 || cname[0].RData != "10.sub.150.168.192.in-addr.arpa." {
		t.Fatalf("CNAME = %+v; want the hand-written one untouched", cname)
	}
}

func TestAutoPTRWritesAtApexBesideNS(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "10.150.168.192.in-addr.arpa")

	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].Name != "@" || ptr[0].RData != "bifrost.e412.in." {
		t.Fatalf("PTR = %+v; want one at \"@\" pointing to bifrost.e412.in.", ptr)
	}
	if ns := srv.recordsByType(t, rev, "NS"); len(ns) != 1 {
		t.Fatalf("NS = %+v; want the apex NS still there beside it", ns)
	}
}

func TestAutoPTRBumpsReverseZoneSerial(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")

	before := srv.zone(t, rev).SOASerial
	rid := srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	afterWrite := srv.zone(t, rev).SOASerial
	if afterWrite != before+1 {
		t.Fatalf("reverse serial %d -> %d after the PTR was written, want +1", before, afterWrite)
	}

	srv.do(t, "DELETE", fmt.Sprintf("/api/v1/zones/%d/records/%d", fwd, rid), "")
	if afterDelete := srv.zone(t, rev).SOASerial; afterDelete != afterWrite+1 {
		t.Fatalf("reverse serial %d -> %d after the PTR was removed, want +1", afterWrite, afterDelete)
	}

	// A forward write with no PTR to maintain must leave it alone.
	quiet := srv.zone(t, rev).SOASerial
	srv.createRecord(t, fwd, `{"name":"notes","type":"TXT","ttl":300,"rdata":"\"hello\""}`)
	if got := srv.zone(t, rev).SOASerial; got != quiet {
		t.Fatalf("reverse serial moved to %d on a write that touched no PTR, want %d", got, quiet)
	}
}

// First wins: a second name at the same address must not steal the reverse.
func TestAutoPTRDoesNotOverwriteExisting(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	path := fmt.Sprintf("/api/v1/zones/%d/records", fwd)

	srv.do(t, "POST", path, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	srv.do(t, "POST", path, `{"name":"nas","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].RData != "bifrost.e412.in." {
		t.Fatalf("PTR = %+v; want the first writer to keep it", ptr)
	}
}

func TestAutoPTRMovesOnUpdate(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	path := fmt.Sprintf("/api/v1/zones/%d/records", fwd)

	rid := srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	srv.do(t, "PUT", fmt.Sprintf("%s/%d", path, rid),
		`{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.11"}`)

	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].Name != "11" {
		t.Fatalf("PTR = %+v; want it moved to \"11\"", ptr)
	}
}

func TestAutoPTRRemovedOnDelete(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	rid := srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	srv.do(t, "DELETE", fmt.Sprintf("/api/v1/zones/%d/records/%d", fwd, rid), "")
	if ptr := srv.recordsByType(t, rev, "PTR"); len(ptr) != 0 {
		t.Fatalf("PTR = %+v; want it removed with the A record", ptr)
	}
}

// A PTR the user wrote by hand must survive the A record being deleted.
func TestAutoPTRLeavesForeignPTRAlone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, rev, `{"name":"10","type":"PTR","ttl":300,"rdata":"handmade.e412.in."}`)
	rid := srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	srv.do(t, "DELETE", fmt.Sprintf("/api/v1/zones/%d/records/%d", fwd, rid), "")
	ptr := srv.recordsByType(t, rev, "PTR")
	if len(ptr) != 1 || ptr[0].RData != "handmade.e412.in." {
		t.Fatalf("PTR = %+v; want the hand-written one untouched", ptr)
	}
}

// Deleting the whole forward zone must retire the PTRs its records owned, exactly as
// deleting one A record does.
func TestAutoPTRRetiredWhenForwardZoneDeleted(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	srv.createRecord(t, fwd, `{"name":"nas","type":"A","ttl":300,"rdata":"192.168.150.11"}`)
	snap := srv.captureReloads()

	if rec := srv.do(t, "DELETE", fmt.Sprintf("/api/v1/zones/%d", fwd), ""); rec.Code != http.StatusNoContent {
		t.Fatalf("delete zone: status = %d body = %s", rec.Code, rec.Body)
	}

	if ptr := srv.recordsByType(t, rev, ptrType); len(ptr) != 0 {
		t.Fatalf("PTRs = %+v; want them retired with the zone whose records owned them", ptr)
	}
	if got := snap.servedPTRs(rev); len(got) != 0 {
		t.Fatalf("reload served PTRs %v; want none — retired after the reload that publishes the delete", got)
	}
}

func TestAutoPTRFollowsAForwardZoneRename(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	snap := srv.captureReloads()

	if rec := srv.do(t, "PATCH", fmt.Sprintf("/api/v1/zones/%d", fwd), `{"name":"nexus.test"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("rename: status = %d body = %s", rec.Code, rec.Body)
	}

	ptr := srv.recordsByType(t, rev, ptrType)
	if len(ptr) != 1 || ptr[0].RData != "bifrost.nexus.test." {
		t.Fatalf("PTRs = %+v; want one pointing at bifrost.nexus.test.", ptr)
	}
	// The rename's own reload has to publish the moved PTR, for the reason
	// TestAutoPTRIsServedByTheSameRequestsReload gives.
	if got := snap.servedPTRs(rev); len(got) != 1 || got[0] != "10" {
		t.Fatalf("reload served PTRs %v; want [10]", got)
	}
}

// Disabling a forward zone takes its names out of service, so the reverse must stop
// answering with them; enabling it again puts them back.
func TestAutoPTRFollowsAForwardZoneBeingDisabledAndEnabled(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	path := fmt.Sprintf("/api/v1/zones/%d", fwd)

	if rec := srv.do(t, "PATCH", path, `{"enabled":false}`); rec.Code != http.StatusNoContent {
		t.Fatalf("disable: status = %d body = %s", rec.Code, rec.Body)
	}
	if ptr := srv.recordsByType(t, rev, ptrType); len(ptr) != 0 {
		t.Fatalf("PTRs = %+v; want them retired with the zone that answers for them", ptr)
	}

	if rec := srv.do(t, "PATCH", path, `{"enabled":true}`); rec.Code != http.StatusNoContent {
		t.Fatalf("enable: status = %d body = %s", rec.Code, rec.Body)
	}
	ptr := srv.recordsByType(t, rev, ptrType)
	if len(ptr) != 1 || ptr[0].RData != "bifrost.e412.in." {
		t.Fatalf("PTRs = %+v; want the zone's PTR back", ptr)
	}
}

func TestAutoPTRZoneDeleteLeavesForeignPTRsAlone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")
	other := srv.createZone(t, "nexus.test")
	rev := srv.createZone(t, "150.168.192.in-addr.arpa")
	srv.createRecord(t, rev, `{"name":"10","type":"PTR","ttl":300,"rdata":"handmade.e412.in."}`)
	srv.createRecord(t, other, `{"name":"gate","type":"A","ttl":300,"rdata":"192.168.150.11"}`)
	// Both decline to take a PTR under the first-wins rule, so neither owns
	// one when the zone holding them is deleted.
	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)
	srv.createRecord(t, fwd, `{"name":"mirror","type":"A","ttl":300,"rdata":"192.168.150.11"}`)

	srv.do(t, "DELETE", fmt.Sprintf("/api/v1/zones/%d", fwd), "")

	got := map[string]string{}
	for _, r := range srv.recordsByType(t, rev, ptrType) {
		got[r.Name] = r.RData
	}
	want := map[string]string{"10": "handmade.e412.in.", "11": "gate.nexus.test."}
	if len(got) != len(want) {
		t.Fatalf("PTRs = %v, want %v", got, want)
	}
	for name, rdata := range want {
		if got[name] != rdata {
			t.Errorf("PTR %q = %q, want %q", name, got[name], rdata)
		}
	}
}

// Auto-PTR is the fifth write path into a zone, and the only automatic one.
func TestAutoPTRSkipsSecondaryZone(t *testing.T) {
	srv := newTestServer(t)
	fwd := srv.createZone(t, "e412.in")

	rev := createSecondary(t, srv, "150.168.192.in-addr.arpa", "203.0.113.9")
	// A secondary that has transferred, so it is answering rather than sitting
	// in the "never transferred" state Zone.Serving refuses outright.
	z := srv.zone(t, rev)
	now := time.Now().UnixMilli()
	z.RefreshedAt, z.ExpiresAt = now-60_000, now+604_800_000
	if err := srv.store.Zones().UpdateZone(t.Context(), z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}
	before := srv.zone(t, rev).SOASerial

	srv.createRecord(t, fwd, `{"name":"bifrost","type":"A","ttl":300,"rdata":"192.168.150.10"}`)

	if ptr := srv.recordsByType(t, rev, "PTR"); len(ptr) != 0 {
		t.Fatalf("auto-PTR wrote into a secondary zone: %+v", ptr)
	}
	// The serial is the half that outlives the next transfer's cleanup.
	if after := srv.zone(t, rev).SOASerial; after != before {
		t.Errorf("auto-PTR bumped a secondary's serial %d -> %d; that number is its primary's to advance",
			before, after)
	}
}
