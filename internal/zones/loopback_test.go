package zones_test

import (
	"context"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/aloks98/dnsaur/internal/zones"
	"github.com/miekg/dns"
)

// D2's client (Transferrer, transfer.go) and D3's server (TransferServer,
// transferserver.go) were each written against the RFCs, not against each other.

// loopbackRecords is half a dozen record types whose presentation format is easy to
// get subtly wrong across a wire round trip: A, AAAA, MX, TXT, CNAME, SRV.
func loopbackRecords() []store.ZoneRecord {
	return []store.ZoneRecord{
		{Name: "@", Type: "NS", TTL: 300, RData: "ns1." + transferApex + ".", Enabled: true},
		{Name: "ns1", Type: "A", TTL: 300, RData: "10.20.0.1", Enabled: true},
		{Name: "bifrost", Type: "A", TTL: 300, RData: "10.20.0.2", Enabled: true},
		{Name: "bifrost", Type: "AAAA", TTL: 300, RData: "2001:db8::2", Enabled: true},
		{Name: "@", Type: "MX", TTL: 300, RData: "10 mail." + transferApex + ".", Enabled: true},
		{Name: "mail", Type: "A", TTL: 300, RData: "10.20.0.3", Enabled: true},
		{Name: "@", Type: "TXT", TTL: 300, RData: `"v=spf1 -all"`, Enabled: true},
		{Name: "www", Type: "CNAME", TTL: 300, RData: "bifrost." + transferApex + ".", Enabled: true},
		{Name: "_sip._tcp", Type: "SRV", TTL: 300, RData: "10 20 5060 bifrost." + transferApex + ".", Enabled: true},
		{Name: "disabled", Type: "A", TTL: 300, RData: "10.20.0.9", Enabled: false},
	}
}

const loopbackBigRecordCount = 2000

// loopbackBigRecords is that zone, under transferApex so both fixtures agree
// on the name the way loopbackRecords does.
func loopbackBigRecords(n int) []store.ZoneRecord {
	recs := make([]store.ZoneRecord, 0, n+1)
	recs = append(recs, store.ZoneRecord{
		Name: "@", Type: "NS", TTL: 300, RData: "ns1." + transferApex + ".", Enabled: true,
	})
	for i := range n {
		recs = append(recs, store.ZoneRecord{
			Name: fmt.Sprintf("host%04d-of-big-zone", i), Type: "A", TTL: 300,
			RData: fmt.Sprintf("10.%d.%d.%d", i>>16&0xff, i>>8&0xff, i&0xff), Enabled: true,
		})
	}
	return recs
}

func loopbackPrimaryZone(acl string) store.Zone {
	return store.Zone{
		Name: transferApex, Type: "primary", Enabled: true, AllowTransfer: acl,
		SOANS: "ns1." + transferApex, SOAMbox: "hostmaster." + transferApex,
		SOASerial: 777, SOARefresh: 900, SOARetry: 300, SOAExpire: 604800,
		SOAMinimum: 900, SOATTL: 900,
	}
}

type recordFingerprint struct {
	name, typ string
	ttl       uint32
	rdata     string
}

func recordFingerprints(recs []store.ZoneRecord) map[recordFingerprint]int {
	out := make(map[recordFingerprint]int, len(recs))
	for _, r := range recs {
		if !r.Enabled {
			continue
		}
		out[recordFingerprint{name: strings.ToLower(r.Name), typ: strings.ToUpper(r.Type), ttl: r.TTL, rdata: r.RData}]++
	}
	return out
}

func assertRecordSetMatchesLoopback(t *testing.T, got []store.ZoneRecord) {
	t.Helper()
	gotSet := recordFingerprints(got)
	wantSet := recordFingerprints(loopbackRecords())

	for k, n := range wantSet {
		if gotSet[k] != n {
			t.Errorf("record %+v: got %d, want %d", k, gotSet[k], n)
		}
	}
	for k, n := range gotSet {
		if wantSet[k] != n {
			t.Errorf("record %+v arrived on the secondary but is not in the primary's zone: %d", k, n)
		}
	}
}

func loopbackKey(t *testing.T, primary, secondary store.Store, name string) (primaryID, secondaryID int64) {
	t.Helper()
	ctx := context.Background()
	secret := base64.StdEncoding.EncodeToString([]byte("a-loopback-transfer-secret-of-length"))
	k := store.TSIGKey{
		Name: dns.CanonicalName(name), Algorithm: dns.HmacSHA256, Secret: secret,
		CreatedAt: time.Now().UnixMilli(),
	}
	pid, err := primary.TSIGKeys().Create(ctx, k)
	if err != nil {
		t.Fatalf("primary TSIGKeys().Create: %v", err)
	}
	sid, err := secondary.TSIGKeys().Create(ctx, k)
	if err != nil {
		t.Fatalf("secondary TSIGKeys().Create: %v", err)
	}
	return pid, sid
}

func TestADnsaurSecondaryTransfersFromADnsaurPrimary(t *testing.T) {
	primary := newXFRFixture(t, loopbackPrimaryZone("127.0.0.0/8"), loopbackRecords())
	sec := newTransferFixture(t, primary.addr, 0)

	res, err := sec.transferrer().Transfer(context.Background(), sec.zone(t))
	if err != nil {
		t.Fatalf("transfer: %v", err)
	}
	if res.Serial != 777 {
		t.Errorf("serial = %d, want the primary's 777", res.Serial)
	}

	z := sec.zone(t)
	if z.SOASerial != 777 {
		t.Errorf("zone row's soa_serial = %d, want the primary's 777", z.SOASerial)
	}
	if z.RefreshedAt == 0 {
		t.Error("refreshed_at was not stamped")
	}
	if z.ExpiresAt == 0 {
		t.Error("expires_at was not stamped")
	}

	got, err := sec.st.Zones().Records(context.Background(), sec.zoneID)
	if err != nil {
		t.Fatalf("Records: %v", err)
	}
	assertRecordSetMatchesLoopback(t, got)

	m := sec.ask(t, "bifrost."+transferApex, dns.TypeA)
	if m.Rcode != dns.RcodeSuccess || len(m.Answer) == 0 {
		t.Fatalf("secondary did not answer bifrost.%s after transfer: rcode=%s answers=%v",
			transferApex, dns.RcodeToString[m.Rcode], m.Answer)
	}
	a, ok := m.Answer[0].(*dns.A)
	if !ok || a.A.String() != "10.20.0.2" {
		t.Fatalf("answer = %v, want the A record transferred from the primary", m.Answer)
	}
}

func TestTheLoopbackTransferIsSignedEndToEnd(t *testing.T) {
	keyName := "ns2." + transferApex
	primary := newXFRFixture(t, loopbackPrimaryZone("key:"+dns.CanonicalName(keyName)), loopbackRecords())
	sec := newTransferFixture(t, primary.addr, 0)

	_, secKeyID := loopbackKey(t, primary.st, sec.st, keyName)
	z := sec.zone(t)
	z.TSIGKeyID = secKeyID
	if err := sec.st.Zones().UpdateZone(context.Background(), z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}

	res, err := sec.transferrer().Transfer(context.Background(), sec.zone(t))
	if err != nil {
		t.Fatalf("signed loopback transfer: %v", err)
	}
	if res.Serial != 777 {
		t.Errorf("serial = %d, want the primary's 777", res.Serial)
	}

	got, err := sec.st.Zones().Records(context.Background(), sec.zoneID)
	if err != nil {
		t.Fatalf("Records: %v", err)
	}
	assertRecordSetMatchesLoopback(t, got)

	m := sec.ask(t, "bifrost."+transferApex, dns.TypeA)
	if m.Rcode != dns.RcodeSuccess || len(m.Answer) == 0 {
		t.Fatalf("secondary did not answer bifrost.%s after a signed transfer: rcode=%s",
			transferApex, dns.RcodeToString[m.Rcode])
	}
}

func TestASignedLoopbackTransferCrossesEnvelopeBoundaries(t *testing.T) {
	keyName := "ns2." + transferApex
	primary := newXFRFixture(t,
		loopbackPrimaryZone("key:"+dns.CanonicalName(keyName)),
		loopbackBigRecords(loopbackBigRecordCount))
	sec := newTransferFixture(t, primary.addr, 0)

	_, secKeyID := loopbackKey(t, primary.st, sec.st, keyName)
	z := sec.zone(t)
	z.TSIGKeyID = secKeyID
	if err := sec.st.Zones().UpdateZone(context.Background(), z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}

	res, err := sec.transferrer().Transfer(context.Background(), sec.zone(t))
	if err != nil {
		t.Fatalf("signed multi-envelope loopback transfer: %v", err)
	}
	// The NS plus every A record, and not one fewer: an envelope silently
	// dropped between the two halves would land here.
	if want := loopbackBigRecordCount + 1; res.Records != want {
		t.Errorf("installed %d records, want %d", res.Records, want)
	}

	got, err := sec.st.Zones().Records(context.Background(), sec.zoneID)
	if err != nil {
		t.Fatalf("Records: %v", err)
	}
	if want := loopbackBigRecordCount + 1; len(got) != want {
		t.Fatalf("the secondary holds %d records, want %d", len(got), want)
	}

	// One record from each end of the stream, so a transfer truncated at an
	// envelope boundary cannot pass by holding the first envelope alone.
	for _, name := range []string{"host0000-of-big-zone", fmt.Sprintf("host%04d-of-big-zone", loopbackBigRecordCount-1)} {
		m := sec.ask(t, name+"."+transferApex, dns.TypeA)
		if m.Rcode != dns.RcodeSuccess || len(m.Answer) == 0 {
			t.Fatalf("secondary did not answer %s after the transfer: rcode=%s", name, dns.RcodeToString[m.Rcode])
		}
	}
}

func TestAZoneServedOverAXFRExcludesDisabledRecords(t *testing.T) {
	primary := newXFRFixture(t, loopbackPrimaryZone("127.0.0.0/8"), loopbackRecords())
	sec := newTransferFixture(t, primary.addr, 0)

	if _, err := sec.transferrer().Transfer(context.Background(), sec.zone(t)); err != nil {
		t.Fatalf("transfer: %v", err)
	}

	got, err := sec.st.Zones().Records(context.Background(), sec.zoneID)
	if err != nil {
		t.Fatalf("Records: %v", err)
	}
	for _, r := range got {
		if strings.EqualFold(r.Name, "disabled") {
			t.Fatalf("a disabled record from the primary reached the secondary: %+v", r)
		}
	}

	// The same thing a querier sees: the name does not exist at all, not
	// merely "no A record here".
	m := sec.ask(t, "disabled."+transferApex, dns.TypeA)
	if m.Rcode != dns.RcodeNameError {
		t.Errorf("rcode = %s, want NXDOMAIN: a disabled record must not exist on the secondary either", dns.RcodeToString[m.Rcode])
	}
}

func listenNotify(t *testing.T, f *transferFixture) string {
	t.Helper()
	ns := zones.NewNotifyServer(f.resolver, f.st.Zones(), f.refresher(),
		zones.WithNotifyProbes(f.transferrer()))
	// Reaching the pipeline means the intercept did not fire, and NOTIMP is
	// an rcode the gate never produces — the same trick newXFRFixture uses.
	srv := dnssrv.NewServer("127.0.0.1:0", dnssrv.HandlerFunc(
		func(_ context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
			t.Errorf("a NOTIFY reached the pipeline: %v", req.Msg.Question)
			m := new(dns.Msg)
			m.SetRcode(req.Msg, dns.RcodeNotImplemented)
			return &dnssrv.Response{Msg: m}, nil
		}),
		dnssrv.WithTSIGKeys(f.st.TSIGKeys()),
		dnssrv.WithNotifies(ns))
	if err := srv.Start(); err != nil {
		t.Fatalf("secondary listener: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })
	return srv.Addr()
}

// awaitAnswer polls the secondary's resolver until qname resolves, or the deadline
// passes.
func awaitAnswer(t *testing.T, f *transferFixture, qname string, qtype uint16) *dns.Msg {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if err := f.resolver.Reload(context.Background()); err != nil {
			t.Fatalf("Reload: %v", err)
		}
		m := askResolver(t, f.resolver, qname, qtype)
		if m.Rcode == dns.RcodeSuccess && len(m.Answer) > 0 {
			return m
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s never resolved on the secondary within the deadline", qname)
	return nil
}

func addRecordAndBump(t *testing.T, f *xfrFixture, name, addr string) {
	t.Helper()
	ctx := context.Background()
	if _, err := f.st.Zones().AddRecord(ctx, store.ZoneRecord{
		ZoneID: f.zoneID, Name: name, Type: "A", TTL: 300, RData: addr, Enabled: true,
	}); err != nil {
		t.Fatalf("AddRecord: %v", err)
	}
	if err := f.st.Zones().BumpSerial(ctx, f.zoneID); err != nil {
		t.Fatalf("BumpSerial: %v", err)
	}
	if err := f.res.Reload(ctx); err != nil {
		t.Fatalf("primary Reload: %v", err)
	}
}

func TestLoopbackNotifyDrivesTheTransfer(t *testing.T) {
	ctx := context.Background()
	primary := newXFRFixture(t, loopbackPrimaryZone("127.0.0.0/8"), loopbackRecords(), withResolvingPipeline())
	sec := newTransferFixture(t, primary.addr, 0)
	secAddr := listenNotify(t, sec)

	if _, err := sec.transferrer().Transfer(ctx, sec.zone(t)); err != nil {
		t.Fatalf("initial transfer: %v", err)
	}

	// The scheduler must not be able to explain what follows.
	z := sec.zone(t)
	z.SOARefresh = 86400
	z.SOARetry = 86400
	if err := sec.st.Zones().UpdateZone(ctx, z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}

	// The primary now names the secondary, and gains a record.
	pz, err := primary.st.Zones().Zone(ctx, primary.zoneID)
	if err != nil {
		t.Fatalf("primary Zone: %v", err)
	}
	pz.NotifyTo = secAddr
	if err := primary.st.Zones().UpdateZone(ctx, pz); err != nil {
		t.Fatalf("primary UpdateZone: %v", err)
	}
	addRecordAndBump(t, primary, "notified", "10.20.0.99")

	notifier := zones.NewNotifier(primary.st.Zones(), primary.st.Notifies(), primary.st.TSIGKeys())
	if err := notifier.Pass(ctx); err != nil {
		t.Fatalf("notifier pass: %v", err)
	}

	m := awaitAnswer(t, sec, "notified."+transferApex, dns.TypeA)
	a, ok := m.Answer[0].(*dns.A)
	if !ok || a.A.String() != "10.20.0.99" {
		t.Fatalf("answer = %v, want the record added on the primary", m.Answer)
	}

	// The whole zone arrived, not a coincidence: the serials agree.
	after := sec.zone(t)
	pzAfter, _ := primary.st.Zones().Zone(ctx, primary.zoneID)
	if after.SOASerial != pzAfter.SOASerial {
		t.Errorf("secondary serial = %d, primary = %d", after.SOASerial, pzAfter.SOASerial)
	}

	// The mechanism, not just the outcome: WithNotifyProbes actually ran.
	if n := primary.probeQueries.Load(); n == 0 {
		t.Error("the secondary never asked the primary for its SOA before transferring: WithNotifyProbes is not wired")
	}
}

func TestLoopbackNotifyIsSignedWhenTheTargetNamesAKey(t *testing.T) {
	ctx := context.Background()
	keyName := "ns2." + transferApex
	primary := newXFRFixture(t, loopbackPrimaryZone("key:"+dns.CanonicalName(keyName)), loopbackRecords(), withResolvingPipeline())
	sec := newTransferFixture(t, primary.addr, 0)
	_, secKeyID := loopbackKey(t, primary.st, sec.st, keyName)
	secAddr := listenNotify(t, sec)

	z := sec.zone(t)
	z.TSIGKeyID = secKeyID
	z.SOARefresh = 86400
	z.SOARetry = 86400
	if err := sec.st.Zones().UpdateZone(ctx, z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}
	if _, err := sec.transferrer().Transfer(ctx, sec.zone(t)); err != nil {
		t.Fatalf("initial signed transfer: %v", err)
	}

	pz, _ := primary.st.Zones().Zone(ctx, primary.zoneID)
	pz.NotifyTo = secAddr + " key:" + dns.CanonicalName(keyName)
	if err := primary.st.Zones().UpdateZone(ctx, pz); err != nil {
		t.Fatalf("primary UpdateZone: %v", err)
	}
	addRecordAndBump(t, primary, "signed", "10.20.0.98")

	notifier := zones.NewNotifier(primary.st.Zones(), primary.st.Notifies(), primary.st.TSIGKeys())
	if err := notifier.Pass(ctx); err != nil {
		t.Fatalf("notifier pass: %v", err)
	}

	m := awaitAnswer(t, sec, "signed."+transferApex, dns.TypeA)
	if a, ok := m.Answer[0].(*dns.A); !ok || a.A.String() != "10.20.0.98" {
		t.Fatalf("answer = %v, want the record added on the primary", m.Answer)
	}
}

func TestLoopbackUnsignedNotifyToAKeyedSecondaryIsRefused(t *testing.T) {
	ctx := context.Background()
	keyName := "ns2." + transferApex
	primary := newXFRFixture(t, loopbackPrimaryZone("key:"+dns.CanonicalName(keyName)), loopbackRecords(), withResolvingPipeline())
	sec := newTransferFixture(t, primary.addr, 0)
	_, secKeyID := loopbackKey(t, primary.st, sec.st, keyName)
	secAddr := listenNotify(t, sec)

	z := sec.zone(t)
	z.TSIGKeyID = secKeyID
	z.SOARefresh = 86400
	z.SOARetry = 86400
	if err := sec.st.Zones().UpdateZone(ctx, z); err != nil {
		t.Fatalf("UpdateZone: %v", err)
	}
	if _, err := sec.transferrer().Transfer(ctx, sec.zone(t)); err != nil {
		t.Fatalf("initial signed transfer: %v", err)
	}

	pz, _ := primary.st.Zones().Zone(ctx, primary.zoneID)
	pz.NotifyTo = secAddr // deliberately no key:
	if err := primary.st.Zones().UpdateZone(ctx, pz); err != nil {
		t.Fatalf("primary UpdateZone: %v", err)
	}
	addRecordAndBump(t, primary, "unsigned", "10.20.0.97")

	notifier := zones.NewNotifier(primary.st.Zones(), primary.st.Notifies(), primary.st.TSIGKeys())
	if err := notifier.Pass(ctx); err != nil {
		t.Fatalf("notifier pass: %v", err)
	}

	// Give it the same window the positive test gets, then assert nothing
	// arrived. The refusal is the point.
	time.Sleep(500 * time.Millisecond)
	if err := sec.resolver.Reload(ctx); err != nil {
		t.Fatalf("Reload: %v", err)
	}
	m := askResolver(t, sec.resolver, "unsigned."+transferApex, dns.TypeA)
	if m.Rcode == dns.RcodeSuccess && len(m.Answer) > 0 {
		t.Fatal("an unsigned NOTIFY to a keyed secondary caused a transfer")
	}

	// The absence above proves only that no transfer happened — which is also what a
	// NOTIFY that never left the process, or never reached the secondary, would look
	// like.
	rows, err := primary.st.Notifies().ByZone(ctx, primary.zoneID)
	if err != nil {
		t.Fatalf("ByZone: %v", err)
	}
	var found bool
	for _, row := range rows {
		if row.Target != secAddr {
			continue
		}
		found = true
		if row.Attempts != zones.MaxNotifyAttempts {
			t.Errorf("attempts = %d, want %d (the round should have ended on the REFUSED reply)",
				row.Attempts, zones.MaxNotifyAttempts)
		}
		if !strings.Contains(row.LastError, "REFUSED") {
			t.Errorf("last_error = %q, want it to contain REFUSED", row.LastError)
		}
	}
	if !found {
		t.Fatalf("no queue row for target %q", secAddr)
	}
}
