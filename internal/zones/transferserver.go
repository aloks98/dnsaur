package zones

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Serving a zone to another nameserver: the gate that decides whether a transfer
// happens at all, and what is said when it does not.

// TransferServer answers AXFR and IXFR from the served snapshot.
type TransferServer struct {
	res *Resolver
	// zs is where a transfer request's outcome is recorded (NoteTransferRequest).
	zs store.ZoneStore
	// Use a single clock for transfer decisions and timestamps.
	now func() time.Time
	// slots is the concurrency cap: one buffered channel, filled to its capacity
	// while a transfer streams and drained when it stops, however it stops.
	slots chan struct{}
	// replicaAllow admits registered replicas using the sync key for any
	// primary zone. A nil callback leaves only the explicit ACL.
	replicaAllow ReplicaAllow
	// hold, when set, runs once a transfer has taken its slot and is about to
	// stream, before anything is written.
	hold func()
	// mu guards lastNote, the throttle state behind note.
	mu       sync.Mutex
	lastNote map[int64]noteState
}

// DefaultMaxConcurrentTransfers is the concurrency cap in effect
// when WithMaxConcurrentTransfers is not given.
const DefaultMaxConcurrentTransfers = 4

// TransferServerOption configures a TransferServer at construction.
type TransferServerOption func(*TransferServer)

// WithTransferServerNow replaces the clock the gate reads.
func WithTransferServerNow(now func() time.Time) TransferServerOption {
	return func(t *TransferServer) { t.now = now }
}

// WithMaxConcurrentTransfers overrides the concurrency cap.
func WithMaxConcurrentTransfers(n int) TransferServerOption {
	return func(t *TransferServer) {
		if n < 1 {
			n = 1
		}
		t.slots = make(chan struct{}, n)
	}
}

// ReplicaAllow answers whether a transfer of a primary zone, verified under
// keyName from peer, is a registered replica's pull. internal/app answers it
// from the replica registry: the key is the one sync.tsig_key_id designates,
// and the peer is the host of some registered replica's dns_addr.
type ReplicaAllow func(keyName string, peer netip.Addr) bool

// WithReplicaAllow installs that clause. Production passes it on a main;
// without it a transfer is decided by allow_transfer alone.
func WithReplicaAllow(f ReplicaAllow) TransferServerOption {
	return func(t *TransferServer) { t.replicaAllow = f }
}

// WithTransferHook installs the hook a test holds a transfer open with; see
// TransferServer.hold. Production has no caller for this.
func WithTransferHook(fn func()) TransferServerOption {
	return func(t *TransferServer) { t.hold = fn }
}

// NewTransferServer returns the handler dnssrv routes AXFR and IXFR to.
func NewTransferServer(r *Resolver, zs store.ZoneStore, opts ...TransferServerOption) *TransferServer {
	t := &TransferServer{
		res: r, zs: zs, now: time.Now,
		slots:    make(chan struct{}, DefaultMaxConcurrentTransfers),
		lastNote: make(map[int64]noteState),
	}
	for _, opt := range opts {
		opt(t)
	}
	return t
}

// refusal is why a transfer will not happen, and what to say about it.
type refusal struct {
	rcode    int
	tsigCode uint16 // dns.RcodeBadKey/BadSig/BadTime, or 0 for no TSIG error RR
	reason   string // the log line, and last_xfr_error once outcomes are recorded
}

// ServeTransfer answers one transfer query.
func (t *TransferServer) ServeTransfer(ctx context.Context, w dns.ResponseWriter, q *dns.Msg, key string, tsigErr error) {
	if err := t.serve(ctx, w, q, key, tsigErr); err != nil {
		// Nothing above can act on it: the connection is this handler's, and
		// a peer that has gone away mid-transfer is the ordinary case rather
		// than a fault of this server.
		slog.Warn("zone transfer ended early", "qname", qnameOf(q), "peer", peerAddr(w), "err", err)
	}
}

func (t *TransferServer) serve(ctx context.Context, w dns.ResponseWriter, q *dns.Msg, key string, tsigErr error) error {
	peer := peerAddr(w)
	z, ref := t.decide(q, peer, key, tsigErr)

	_, isUDP := w.RemoteAddr().(*net.UDPAddr)
	if ref == nil && isUDP && q.Question[0].Qtype == dns.TypeAXFR {
		// RFC 5936 §4.2: "AXFR sessions over UDP transport are not defined."
		// It names no rcode, so NOTIMP is ours, and it is the honest one for
		// a transport this server does not implement.
		ref = &refusal{rcode: dns.RcodeNotImplemented, reason: "AXFR over UDP is not defined"}
	}

	if ref != nil {
		return t.refuse(ctx, w, q, z, peer, isUDP, key, tsigErr, ref)
	}

	if isUDP {
		slog.Info("zone transfer answered with a serial",
			"zone", z.Name, "peer", peer, "key", key, "serial", z.SOASerial, "transport", "udp")
		return answerSOAOnly(w, q, z, key, tsigErr)
	}

	// Answer an IXFR client whose serial is current or newer with the SOA alone (RFC
	// 1995 §2).
	if q.Question[0].Qtype == dns.TypeIXFR {
		if serial, ok := clientSerial(q); ok && !SerialNewer(z.SOASerial, serial) {
			slog.Info("zone transfer answered with a serial",
				"zone", z.Name, "peer", peer, "key", key, "serial", z.SOASerial,
				"transport", "tcp", "client_serial", serial)
			// Recorded like any other transfer request that arrived over TCP:
			// a peer asked and was answered, which is what last_xfr_at and
			// last_xfr_peer say.
			t.note(context.WithoutCancel(ctx), z, peer, "")
			return answerSOAOnly(w, q, z, key, tsigErr)
		}
	}

	// The slot is taken here, after both UDP branches above have already returned,
	// and nowhere earlier.
	select {
	case t.slots <- struct{}{}:
	default:
		ref := &refusal{rcode: dns.RcodeServerFailure, reason: "at the concurrent transfer limit"}
		return t.refuse(ctx, w, q, z, peer, isUDP, key, tsigErr, ref)
	}
	// Release once after wire I/O. The defer covers panics and early returns.
	released := false
	freeSlot := func() {
		if released {
			return
		}
		released = true
		<-t.slots
	}
	defer freeSlot()

	// Acquire a slot before rendering to bound the memory used by concurrent
	// transfers.
	answer, err := zoneAnswer(z)
	if err != nil {
		// A record that will not render aborts the transfer rather than being
		// skipped.
		freeSlot()
		return t.refuse(ctx, w, q, z, peer, isUDP, key, tsigErr, &refusal{rcode: dns.RcodeServerFailure, reason: err.Error()})
	}

	if t.hold != nil {
		// Test-only; see WithTransferHook.
		t.hold()
	}

	start := t.now()
	// Closing the connection interrupts a blocked write that cannot check the
	// deadline itself.
	stopWatchdog := watchStalledWrite(ctx, w)
	envelopes, err := stream(ctx, w, q, answer, key, tsigErr)
	// Before freeSlot, and unconditionally: past this point the stream is over
	// and the connection is the server's to keep, so a ctx that ends a moment
	// later (dnssrv cancels it the instant ServeTransfer returns) must not
	// close a connection that is no longer being written to.
	stopWatchdog()
	// The slot bounds a stalled WriteMsg; it has nothing to do with the bookkeeping
	// below, which is a synchronous database write.
	freeSlot()
	if err != nil {
		// A stream that errors partway (a peer gone mid-transfer) is not a
		// served transfer: ServeTransfer's own "zone transfer ended early"
		// warning covers it, and nothing here claims otherwise.
		return err
	}

	// dur and the envelope count are only known once the stream has
	// actually finished, which is why the served log and the state write
	// both happen after it rather than before, unlike every refusal above.
	dur := t.now().Sub(start)
	slog.Info("zone transfer served",
		"zone", z.Name, "peer", peer, "key", key, "serial", z.SOASerial,
		"records", len(answer), "envelopes", envelopes, "dur", dur)
	t.note(context.WithoutCancel(ctx), z, peer, "")
	return nil
}

// refuse logs and records a rejected transfer before writing the error response.
func (t *TransferServer) refuse(ctx context.Context, w dns.ResponseWriter, q *dns.Msg, z *Zone, peer netip.Addr, isUDP bool, key string, tsigErr error, ref *refusal) error {
	attrs := []any{"peer", peer, "key", key, "rcode", dns.RcodeToString[ref.rcode], "reason", ref.reason}
	if z != nil {
		if !isUDP {
			t.note(ctx, z, peer, ref.reason)
		}
		attrs = append([]any{"zone", z.Name}, attrs...)
	} else {
		attrs = append([]any{"qname", qnameOf(q)}, attrs...)
	}
	// Warn is for the refusal an operator is hunting: a peer the ACL turned away
	// from a zone this server holds, which is what "ns2 has stopped updating" nearly
	// always is.
	level := slog.LevelWarn
	if z == nil || isUDP {
		level = slog.LevelDebug
	}
	slog.Log(ctx, level, "zone transfer refused", attrs...)
	return writeRefusal(w, q, ref.rcode, ref.tsigCode, t.now(), key, tsigErr)
}

// noteState is what note remembers about the last write it actually made for one
// zone: when, and under what outcome.
type noteState struct {
	at     time.Time
	reason string
}

// transferStateThrottle bounds how often a peer can make this server write the zone
// row.
const transferStateThrottle = 10 * time.Second

// Record each attempt once, regardless of transport.
func (t *TransferServer) note(ctx context.Context, z *Zone, peer netip.Addr, reason string) {
	now := t.now()
	t.mu.Lock()
	last, seen := t.lastNote[z.ID]
	changed := !seen || (last.reason == "") != (reason == "")
	if !changed && now.Sub(last.at) < transferStateThrottle {
		t.mu.Unlock()
		return
	}
	t.lastNote[z.ID] = noteState{at: now, reason: reason}
	t.mu.Unlock()

	// peer.String(): netip.Addr carries no port at all — peerAddr already
	// discarded it, since an ephemeral source port is a different number
	// every time and identifies nothing.
	if err := t.zs.NoteTransferRequest(ctx, z.ID, now.UnixMilli(), peer.String(), reason); err != nil {
		// The records are what the transfer is for; the bookkeeping is not worth
		// failing it over.
		slog.Warn("recording a transfer request failed", "zone", z.Name, "err", err)
	}
}

// decide checks the request, zone freshness, signature and transfer permissions in
// order.
func (t *TransferServer) decide(q *dns.Msg, peer netip.Addr, key string, tsigErr error) (*Zone, *refusal) {
	// A transfer names exactly one zone, in class IN, as one of the two transfer
	// types.
	if len(q.Question) != 1 {
		return nil, &refusal{rcode: dns.RcodeFormatError, reason: fmt.Sprintf("a transfer query carries one question, this one carries %d", len(q.Question))}
	}
	question := q.Question[0]
	if question.Qclass != dns.ClassINET {
		return nil, &refusal{rcode: dns.RcodeFormatError, reason: fmt.Sprintf("question class %s is not IN", dns.Class(question.Qclass))}
	}
	switch question.Qtype {
	case dns.TypeAXFR, dns.TypeIXFR:
	default:
		return nil, &refusal{rcode: dns.RcodeFormatError, reason: fmt.Sprintf("qtype %s is neither AXFR nor IXFR", dns.Type(question.Qtype))}
	}

	// Apex, not Find: an AXFR names an apex exactly, and walking suffixes would
	// answer a query for sub.e412.in with e412.in — a zone the peer did not ask for
	// and may not be permitted.
	z := t.res.Snapshot().Apex(question.Name)
	switch {
	case z == nil:
		return nil, &refusal{rcode: dns.RcodeNotAuth, reason: "no zone at that apex"}
	case !z.Enabled:
		return z, &refusal{rcode: dns.RcodeNotAuth, reason: "zone is disabled"}
	}
	switch strings.ToLower(z.Type) {
	case "primary", "secondary":
	default:
		// internal holds the RFC 6303 built-ins, which are empty by construction;
		// forwarder and stub name somewhere else to ask rather than holding data.
		return z, &refusal{rcode: dns.RcodeNotAuth, reason: fmt.Sprintf("zone type %s holds no zone to transfer", z.Type)}
	}

	// A secondary holds its primary's data on loan.
	if strings.EqualFold(z.Type, "secondary") && !z.Serving(t.now().UnixMilli()) {
		reason := "secondary has expired: it can no longer confirm its data is current"
		if z.RefreshedAt == 0 {
			reason = "secondary has never transferred: it holds nothing to serve"
		}
		return z, &refusal{rcode: dns.RcodeServerFailure, reason: reason}
	}

	if tsigErr != nil {
		switch {
		case errors.Is(tsigErr, dnssrv.ErrTSIGUnsigned):
			key = ""
		case errors.Is(tsigErr, dns.ErrSecret), errors.Is(tsigErr, dns.ErrKeyAlg):
			// A key is the triple (name, algorithm, secret), so a name this
			// server does not hold and a name under an algorithm it was not
			// created with are the same answer: we have no such key.
			return z, &refusal{rcode: dns.RcodeNotAuth, tsigCode: dns.RcodeBadKey, reason: "TSIG key is unknown or names the wrong algorithm"}
		case errors.Is(tsigErr, dns.ErrSig):
			return z, &refusal{rcode: dns.RcodeNotAuth, tsigCode: dns.RcodeBadSig, reason: "TSIG signature did not verify"}
		case errors.Is(tsigErr, dns.ErrTime):
			return z, &refusal{rcode: dns.RcodeNotAuth, tsigCode: dns.RcodeBadTime, reason: "TSIG time is outside the fudge window"}
		default:
			// dnssrv.ErrTSIGUnavailable (nothing verified this message) and a key
			// lookup that failed because the store failed.
			return z, &refusal{rcode: dns.RcodeServerFailure, reason: fmt.Sprintf("TSIG could not be checked: %v", tsigErr)}
		}
	}

	entries, err := ParseACL(z.AllowTransfer)
	if err != nil {
		// Fails closed. The API validates on write, so an unparseable value
		// means a hand-edited database; honouring the entries before the bad
		// one would make a typo silently widen the ACL.
		return z, &refusal{rcode: dns.RcodeRefused, reason: fmt.Sprintf("allow_transfer does not parse, refusing every transfer: %v", err)}
	}
	if !ACLAllows(entries, peer, key) && !t.replicaMayPull(z, peer, key, tsigErr) {
		return z, &refusal{rcode: dns.RcodeRefused, reason: "peer matches no allow_transfer entry"}
	}
	return z, nil
}

// replicaMayPull extends the zone ACL for registered replicas authenticated by the
// sync key.
func (t *TransferServer) replicaMayPull(z *Zone, peer netip.Addr, key string, tsigErr error) bool {
	return t.replicaAllow != nil && key != "" && tsigErr == nil &&
		strings.EqualFold(z.Type, "primary") && t.replicaAllow(key, peer)
}

// zoneAnswer builds the whole answer section of a transfer: the SOA, every record,
// and the same SOA again.
func zoneAnswer(z *Zone) ([]dns.RR, error) {
	soa := z.SOA()
	names := make([]string, 0, len(z.Records))
	for name := range z.Records {
		names = append(names, name)
	}
	slices.Sort(names)

	out := make([]dns.RR, 0, len(z.Records)+2)
	out = append(out, soa)
	for _, name := range names {
		for _, rec := range z.Records[name] {
			if strings.EqualFold(rec.Type, "SOA") {
				// A zone's SOA comes from the zone row, and the stream has exactly
				// two places for one.
				continue
			}
			// ToRR is the renderer the query path uses, so what a secondary
			// receives is what a querier is answered with rather than a
			// second spelling of it.
			rr, err := ToRR(RecordFQDN(z.Name, name), rec)
			if err != nil {
				return nil, fmt.Errorf("zone %s: record %s %s will not render: %w", z.Name, name, rec.Type, err)
			}
			out = append(out, rr)
		}
	}
	return append(out, soa), nil
}

// envelopeTargetBytes is what one message of a transfer is filled to.
const envelopeTargetBytes = 16 << 10

// maxTSIGMACLen is the largest MAC any supported algorithm produces (SHA-512, 64
// bytes).
const maxTSIGMACLen = 64

// stream sends the zone in bounded AXFR messages with the SOA at both ends.
func stream(ctx context.Context, w dns.ResponseWriter, q *dns.Msg, answer []dns.RR, key string, tsigErr error) (int, error) {
	edns := q.IsEdns0() != nil
	req := requestTSIG(q, key, tsigErr)
	envelopes := batch(answer, envelopeBudget(q, key, req))

	for i, records := range envelopes {
		// Enforce the overall deadline between messages, even if individual writes
		// succeed.
		if err := ctx.Err(); err != nil {
			return i, err
		}

		m := new(dns.Msg)
		m.SetReply(q)
		m.Authoritative = true
		m.Compress = true
		m.Answer = records
		if i == 0 && edns {
			// Include OPT for EDNS clients. The advertised UDP size does not limit
			// TCP transfers.
			m.SetEdns0(dns.DefaultMsgSize, false)
		}
		if req != nil {
			// RFC 8945 §5.3.1: "The TSIG MUST be included on all DNS messages
			// in the response." A fresh stub per message, because WriteMsg
			// fills this one in and chains its MAC into the next.
			m.Extra = append(m.Extra, dnssrv.ReplyTSIG(m, key, req))
		}
		if err := w.WriteMsg(m); err != nil {
			return i, err
		}
		// After the first, §5.3.1 digests only the timers: "Note that only
		// the timers are included in the second and subsequent messages, not
		// all the TSIG variables." The flag lives on the writer, next to the
		// running MAC it belongs with, so it is set here rather than carried.
		w.TsigTimersOnly(true)
	}
	return len(envelopes), nil
}

// envelopeBudget is how many bytes of records one envelope may carry: the target,
// less everything a message holds besides its answer section.
func envelopeBudget(q *dns.Msg, key string, req *dns.TSIG) int {
	probe := new(dns.Msg)
	probe.SetReply(q)
	if q.IsEdns0() != nil {
		probe.SetEdns0(dns.DefaultMsgSize, false)
	}
	budget := envelopeTargetBytes - probe.Len()
	if req != nil {
		budget -= dns.Len(dnssrv.ReplyTSIG(probe, key, req)) + maxTSIGMACLen
	}
	return budget
}

// batch fills envelopes from rrs, closing one when the next record would take it
// past budget.
func batch(rrs []dns.RR, budget int) [][]dns.RR {
	var (
		out     [][]dns.RR
		current []dns.RR
		size    int
	)
	for _, rr := range rrs {
		n := dns.Len(rr)
		if len(current) > 0 && size+n > budget {
			out, current, size = append(out, current), nil, 0
		}
		current, size = append(current, rr), size+n
	}
	if len(current) > 0 {
		out = append(out, current)
	}
	return out
}

// answerSOAOnly answers a UDP IXFR with this server's current serial and nothing
// else.
func answerSOAOnly(w dns.ResponseWriter, q *dns.Msg, z *Zone, key string, tsigErr error) error {
	m := new(dns.Msg)
	m.SetReply(q)
	m.Authoritative = true
	m.Compress = true
	m.Answer = []dns.RR{z.SOA()}
	if q.IsEdns0() != nil {
		// Echo EDNS support in the response. FitUDPReply uses the request's
		// advertised size for truncation.
		m.SetEdns0(1232, false)
	}

	// Reserve space for TSIG before trimming the reply, then add the stub.
	// Long apex and key names can exhaust the UDP budget.
	var sig *dns.TSIG
	if req := requestTSIG(q, key, tsigErr); req != nil {
		sig = dnssrv.ReplyTSIG(m, key, req)
	}
	dnssrv.FitUDPReply(m, q, sig)
	if sig != nil {
		m.Extra = append(m.Extra, sig)
	}
	return w.WriteMsg(m)
}

// writeRefusal sends the one message a refused transfer or a refused NOTIFY consists
// of.
func writeRefusal(w dns.ResponseWriter, q *dns.Msg, rcode int, tsigCode uint16, now time.Time, key string, tsigErr error) error {
	m := new(dns.Msg)
	m.SetRcode(q, rcode)
	if tsigCode != 0 {
		if rr := errorTSIG(q, tsigCode, now); rr != nil {
			m.Extra = append(m.Extra, rr)
			return w.WriteMsg(m)
		}
	}
	// Sign responses to authenticated requests, including refusals (RFC 8945 §5.3).
	signIfVerified(m, q, key, tsigErr)
	return w.WriteMsg(m)
}

// errorTSIG builds the TSIG error record, or returns nil for an unsigned request.
// BADTIME requires a signed response with the server time.
func errorTSIG(q *dns.Msg, code uint16, now time.Time) *dns.TSIG {
	req := q.IsTsig()
	if req == nil {
		return nil
	}
	rr := &dns.TSIG{
		Hdr:        dns.RR_Header{Name: req.Hdr.Name, Rrtype: dns.TypeTSIG, Class: dns.ClassANY, Ttl: 0},
		Algorithm:  req.Algorithm,
		TimeSigned: uint64(now.Unix()),
		Fudge:      req.Fudge,
		MACSize:    0,
		MAC:        "",
		Error:      code,
		OrigId:     q.Id,
	}
	if code == dns.RcodeBadTime {
		// The client's own time goes back in Time Signed, so the peer can
		// verify a reply its clock disagrees with; ours goes in Other Data,
		// so it can see by how much.
		rr.TimeSigned = req.TimeSigned
		var b [6]byte
		secs := uint64(now.Unix())
		for i := range b {
			b[len(b)-1-i] = byte(secs >> (8 * i))
		}
		rr.OtherLen = uint16(len(b))
		rr.OtherData = hex.EncodeToString(b[:])
	}
	return rr
}

// requestTSIG returns the TSIG a reply to q must be signed under, or nil when there
// is nothing to sign with: a request that carried no signature, or one whose
// signature did not verify.
func requestTSIG(q *dns.Msg, key string, tsigErr error) *dns.TSIG {
	if tsigErr != nil || key == "" {
		return nil
	}
	return q.IsTsig()
}

// signIfVerified attaches the stub TSIG that makes WriteMsg sign m under the key the
// request verified under, for the paths that write one message and so need no room
// reserved for the signature in advance.
func signIfVerified(m *dns.Msg, q *dns.Msg, key string, tsigErr error) {
	if req := requestTSIG(q, key, tsigErr); req != nil {
		m.Extra = append(m.Extra, dnssrv.ReplyTSIG(m, key, req))
	}
}

// peerAddr normalizes the remote IP for ACL comparisons.
func peerAddr(w dns.ResponseWriter) netip.Addr {
	var ip netip.Addr
	switch a := w.RemoteAddr().(type) {
	case *net.TCPAddr:
		ip, _ = netip.AddrFromSlice(a.IP)
	case *net.UDPAddr:
		ip, _ = netip.AddrFromSlice(a.IP)
	}
	return ip.Unmap()
}

// clientSerial reads the serial an IXFR query says the client already holds.
func clientSerial(q *dns.Msg) (uint32, bool) {
	want := dns.CanonicalName(q.Question[0].Name)
	for _, rr := range q.Ns {
		soa, ok := rr.(*dns.SOA)
		if !ok || !strings.EqualFold(dns.CanonicalName(soa.Hdr.Name), want) {
			continue
		}
		return soa.Serial, true
	}
	return 0, false
}

// watchStalledWrite closes w on cancellation. Call the returned function once to
// stop and join the watcher before returning the writer.
func watchStalledWrite(ctx context.Context, w dns.ResponseWriter) func() {
	stopped := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(stopped)
		// The peer receives whatever the kernel already accepted and then a
		// closed connection, which is what a transfer that ran out of time
		// looks like from the far end. It retries on its own SOA schedule.
		_ = w.Close()
	})
	return func() {
		if !stop() {
			<-stopped
		}
	}
}

// qnameOf is the queried name for a log line, for a message that may have no
// question at all.
func qnameOf(q *dns.Msg) string {
	if len(q.Question) == 0 {
		return ""
	}
	return q.Question[0].Name
}
