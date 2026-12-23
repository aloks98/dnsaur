package dnssrv_test

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/miekg/dns"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
)

// recordingNotifies captures what the intercept handed over and answers NOERROR, so
// a test can assert on the routing rather than on any policy.
type recordingNotifies struct {
	mu      sync.Mutex
	calls   int
	key     string
	tsigErr error
	opcode  int
}

func (r *recordingNotifies) ServeNotify(_ context.Context, w dns.ResponseWriter, m *dns.Msg, key string, tsigErr error) {
	r.mu.Lock()
	r.calls++
	r.key = key
	r.tsigErr = tsigErr
	r.opcode = m.Opcode
	r.mu.Unlock()

	reply := new(dns.Msg)
	reply.SetReply(m)
	_ = w.WriteMsg(reply)
}

func (r *recordingNotifies) snapshot() (calls int, key string, opcode int, tsigErr error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls, r.key, r.opcode, r.tsigErr
}

// notifyPipelineHandler is the pipeline.
type notifyPipelineHandler struct{ calls atomic.Int64 }

func (c *notifyPipelineHandler) ServeDNS(_ context.Context, req *dnssrv.Request) (*dnssrv.Response, error) {
	c.calls.Add(1)
	m := new(dns.Msg)
	m.SetReply(req.Msg)
	return &dnssrv.Response{Msg: m, Decision: dnssrv.DecisionForwarded}, nil
}

func TestNotifyNeverReachesThePipeline(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	srv := dnssrv.NewServer("127.0.0.1:0", h, dnssrv.WithNotifies(n))
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg).SetNotify("example.com.")
	c := new(dns.Client)
	reply, _, err := c.Exchange(m, srv.Addr())
	if err != nil {
		t.Fatalf("exchange: %v", err)
	}
	if reply == nil {
		t.Fatal("no reply")
	}
	if got := h.calls.Load(); got != 0 {
		t.Errorf("the pipeline handled %d NOTIFY messages, want 0", got)
	}
	if calls, _, _, _ := n.snapshot(); calls != 1 {
		t.Errorf("ServeNotify called %d times, want 1", calls)
	}
}

func TestNotifyFallsThroughWithoutTheOption(t *testing.T) {
	h := &notifyPipelineHandler{}
	srv := dnssrv.NewServer("127.0.0.1:0", h)
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg).SetNotify("example.com.")
	c := new(dns.Client)
	if _, _, err := c.Exchange(m, srv.Addr()); err != nil {
		t.Fatalf("exchange: %v", err)
	}
	if got := h.calls.Load(); got != 1 {
		t.Errorf("the pipeline handled %d messages, want 1", got)
	}
}

// An ordinary SOA query is not a NOTIFY, and must keep reaching the pipeline.
func TestOrdinarySOAQueryStillReachesThePipeline(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	srv := dnssrv.NewServer("127.0.0.1:0", h, dnssrv.WithNotifies(n))
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg).SetQuestion("example.com.", dns.TypeSOA)
	c := new(dns.Client)
	if _, _, err := c.Exchange(m, srv.Addr()); err != nil {
		t.Fatalf("exchange: %v", err)
	}
	if got := h.calls.Load(); got != 1 {
		t.Errorf("the pipeline handled %d messages, want 1", got)
	}
	if calls, _, _, _ := n.snapshot(); calls != 0 {
		t.Errorf("ServeNotify handled %d messages, want 0", calls)
	}
}

func TestNotifyIsInterceptedOverTCP(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	srv := dnssrv.NewServer("127.0.0.1:0", h, dnssrv.WithNotifies(n))
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg).SetNotify("example.com.")
	c := &dns.Client{Net: "tcp"}
	if _, _, err := c.Exchange(m, srv.Addr()); err != nil {
		t.Fatalf("exchange: %v", err)
	}
	if got := h.calls.Load(); got != 0 {
		t.Errorf("the pipeline handled %d NOTIFY messages over TCP, want 0", got)
	}
	if calls, _, _, _ := n.snapshot(); calls != 1 {
		t.Errorf("ServeNotify called %d times over TCP, want 1", calls)
	}
}

// A transfer is still a transfer: the two intercepts must not shadow one
// another. AXFR carries opcode QUERY, so only the qtype branch may claim it.
func TestTransferStillRoutesToTransfers(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	tr := &fakeTransfers{} // defined in transfers_test.go
	srv := dnssrv.NewServer("127.0.0.1:0", h,
		dnssrv.WithNotifies(n), dnssrv.WithTransfers(tr))
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg)
	m.SetAxfr("example.com.")
	c := &dns.Client{Net: "tcp"}
	_, _, _ = c.Exchange(m, srv.Addr())

	if calls, _, _, _ := n.snapshot(); calls != 0 {
		t.Errorf("ServeNotify claimed an AXFR %d times, want 0", calls)
	}
	if calls, _, _, qtype, _ := tr.snapshot(); calls != 1 || qtype != dns.TypeAXFR {
		t.Errorf("Transfers saw %d calls of qtype %d, want 1 of AXFR", calls, qtype)
	}
}

func TestTheTSIGVerdictIsPassedToTheNotifyHandler(t *testing.T) {
	const keyName = "notify.e412.in."
	const secret = "c2VjcmV0LXNlY3JldC1zZWNyZXQ="
	keys := newFakeKeyStore(store.TSIGKey{Name: keyName, Algorithm: dns.HmacSHA256, Secret: secret})

	n := &recordingNotifies{}
	addr := startServer(t, noopHandler(t), dnssrv.WithTSIGKeys(keys), dnssrv.WithNotifies(n))

	// Signed: the handler sees the canonical key name and no error.
	signed := new(dns.Msg).SetNotify("e412.in.")
	signed.SetTsig(keyName, dns.HmacSHA256, 300, time.Now().Unix())
	c := &dns.Client{TsigSecret: map[string]string{keyName: secret}}
	if _, _, err := c.Exchange(signed, addr); err != nil {
		t.Fatalf("signed notify exchange: %v", err)
	}
	if _, key, _, tsigErr := n.snapshot(); key != keyName || tsigErr != nil {
		t.Fatalf("signed notify: key = %q, err = %v; want %q, nil", key, tsigErr, keyName)
	}

	// Unsigned: no key, and ErrTSIGUnsigned.
	plain := new(dns.Msg).SetNotify("e412.in.")
	if _, _, err := (&dns.Client{}).Exchange(plain, addr); err != nil {
		t.Fatalf("unsigned notify exchange: %v", err)
	}
	if _, key, _, tsigErr := n.snapshot(); key != "" || !errors.Is(tsigErr, dnssrv.ErrTSIGUnsigned) {
		t.Fatalf("unsigned notify: key = %q, err = %v; want \"\", ErrTSIGUnsigned", key, tsigErr)
	}
}

func TestNotifyTimeoutIsItsOwn(t *testing.T) {
	if dnssrv.NotifyTimeout <= 0 || dnssrv.NotifyTimeout >= dnssrv.TransferTimeout {
		t.Fatalf("NotifyTimeout = %v, want a positive bound below TransferTimeout (%v)",
			dnssrv.NotifyTimeout, dnssrv.TransferTimeout)
	}
}

func TestANotifyAskingForAXFRGoesToTheNotifyHandler(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	ft := &fakeTransfers{}
	srv := dnssrv.NewServer("127.0.0.1:0", h, dnssrv.WithNotifies(n), dnssrv.WithTransfers(ft))
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Shutdown(context.Background()) })

	m := new(dns.Msg).SetNotify("example.com.")
	m.Question[0].Qtype = dns.TypeAXFR
	c := new(dns.Client)
	if _, _, err := c.Exchange(m, srv.Addr()); err != nil {
		t.Fatalf("exchange: %v", err)
	}

	if calls, _, opcode, _ := n.snapshot(); calls != 1 || opcode != dns.OpcodeNotify {
		t.Errorf("ServeNotify called %d times (opcode %d), want 1 NOTIFY — "+
			"the qtype decided the route and the opcode did not", calls, opcode)
	}
	if calls, _, _, _, _ := ft.snapshot(); calls != 0 {
		t.Errorf("ServeTransfer handled %d messages, want 0: a NOTIFY is not a transfer request", calls)
	}
	if got := h.calls.Load(); got != 0 {
		t.Errorf("the pipeline handled %d messages, want 0", got)
	}
}

// The mirror of it, so the fix cannot be "route everything to Notifies": an
// ordinary AXFR is Opcode QUERY and still belongs to Transfers.
func TestAnOrdinaryAXFRStillGoesToTheTransferHandler(t *testing.T) {
	h := &notifyPipelineHandler{}
	n := &recordingNotifies{}
	ft := &fakeTransfers{}
	addr := startServer(t, h, dnssrv.WithNotifies(n), dnssrv.WithTransfers(ft))

	askAXFR(t, addr) // sends it over TCP, which is the only way a transfer arrives

	if calls, _, _, qtype, _ := ft.snapshot(); calls != 1 || qtype != dns.TypeAXFR {
		t.Errorf("ServeTransfer called %d times (qtype %d), want 1 AXFR", calls, qtype)
	}
	if calls, _, _, _ := n.snapshot(); calls != 0 {
		t.Errorf("ServeNotify handled %d messages, want 0", calls)
	}
}
