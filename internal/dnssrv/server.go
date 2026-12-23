package dnssrv

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/miekg/dns"
)

type Server struct {
	addr      string
	handler   Handler
	tsig      dns.TsigProvider
	transfers Transfers
	notifies  Notifies
	udp       *dns.Server
	tcp       *dns.Server
	// The sockets the two dns.Servers above were activated on, kept so
	// Shutdown can close them itself when miekg declines to -- see
	// Shutdown.
	pc    net.PacketConn
	ln    net.Listener
	bound string

	tlsConfig *tls.Config
	encrypted bool
}

// Option configures a Server before Start. Nothing here can be changed
// afterwards: Start is where both dns.Servers are built from these values.
type Option func(*Server)

// WithTSIGKeys attaches a TSIG provider backed by keys, so signed messages are
// verified against what the key store holds at the moment they arrive.
func WithTSIGKeys(keys TSIGKeys) Option {
	return func(s *Server) {
		if p := NewTSIGProvider(keys); p != nil {
			s.tsig = p
		}
	}
}

func NewServer(addr string, h Handler, opts ...Option) *Server {
	s := &Server{addr: addr, handler: h}
	for _, o := range opts {
		o(s)
	}
	return s
}

func (s *Server) Start() error {
	if s.tlsConfig != nil {
		ln, err := tls.Listen("tcp", s.addr, s.tlsConfig)
		if err != nil {
			return err
		}
		s.bound = ln.Addr().String()
		s.ln = ln
		// Net is deliberately unset: ActivateAndServe uses the Listener it is given,
		// and this one already speaks TLS.
		s.tcp = &dns.Server{
			Listener:      ln,
			Handler:       dns.HandlerFunc(s.serve),
			TsigProvider:  s.tsig,
			IdleTimeout:   func() time.Duration { return encryptedIdleTimeout },
			MaxTCPQueries: -1,
		}
		serveInBackground(s.tcp, "dot")
		return nil
	}

	// Check if port is fixed (not ephemeral)
	_, port, _ := net.SplitHostPort(s.addr)
	isEphemeral := port == "0" || port == ""

	const maxRetries = 5
	var lastErr error

	for attempt := 0; attempt < maxRetries; attempt++ {
		pc, err := net.ListenPacket("udp", s.addr)
		if err != nil {
			return err
		}
		s.bound = pc.LocalAddr().String()

		ln, err := net.Listen("tcp", s.bound)
		if err != nil {
			_ = pc.Close()
			lastErr = err
			// Only retry for ephemeral ports; fixed ports fail the same way each time
			if !isEphemeral {
				return err
			}
			continue
		}

		// Successfully bound both UDP and TCP
		mux := dns.HandlerFunc(s.serve)
		s.pc, s.ln = pc, ln
		s.udp = &dns.Server{PacketConn: pc, Handler: mux, TsigProvider: s.tsig}
		s.tcp = &dns.Server{Listener: ln, Handler: mux, TsigProvider: s.tsig}
		serveInBackground(s.udp, "udp")
		serveInBackground(s.tcp, "tcp")
		return nil
	}

	return lastErr
}

func (s *Server) Addr() string { return s.bound }

// serveInBackground waits for startup or failure. Calling ShutdownContext before the
// server starts can leave the listener open.
func serveInBackground(srv *dns.Server, what string) {
	started := make(chan struct{})
	srv.NotifyStartedFunc = func() { close(started) }
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := srv.ActivateAndServe(); err != nil {
			slog.Error(what+" server error", "err", err)
		}
	}()
	select {
	case <-started:
	case <-done:
	}
}

// Shutdown stops all listeners and reports every shutdown failure.
func (s *Server) Shutdown(ctx context.Context) error {
	var errs []error
	for _, srv := range []*dns.Server{s.udp, s.tcp} {
		if srv == nil {
			continue
		}
		if err := srv.ShutdownContext(ctx); err != nil {
			errs = append(errs, err)
			errs = append(errs, closeSocket(s.socketFor(srv))...)
		}
	}
	return errors.Join(errs...)
}

// socketFor is the socket srv was activated on, so a refused shutdown
// closes the right one rather than both.
func (s *Server) socketFor(srv *dns.Server) io.Closer {
	switch srv {
	case s.udp:
		if s.pc == nil {
			return nil
		}
		return s.pc
	case s.tcp:
		if s.ln == nil {
			return nil
		}
		return s.ln
	default:
		return nil
	}
}

// closeSocket closes c, reporting anything other than "it was already
// closed" -- the answer on every path where miekg got there first.
func closeSocket(c io.Closer) []error {
	if c == nil {
		return nil
	}
	if err := c.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		return []error{err}
	}
	return nil
}

func (s *Server) serve(w dns.ResponseWriter, m *dns.Msg) {
	// The DNS server verifies TSIG before dispatch.
	key, tsigErr := s.RequireTSIG(w, m)

	if s.transfers != nil && isTransferQuery(m) {
		ctx, cancel := context.WithTimeout(context.Background(), TransferTimeout)
		defer cancel()
		s.transfers.ServeTransfer(ctx, w, m, key, tsigErr)
		return
	}

	if s.notifies != nil && isNotify(m) {
		// Its own deadline and its own writer, and none of the pipeline —
		// which for a NOTIFY is not merely inapplicable but actively wrong:
		// before this branch existed, a NOTIFY for an apex this server does
		// not hold reached the terminal forwarder and was sent upstream.
		ctx, cancel := context.WithTimeout(context.Background(), NotifyTimeout)
		defer cancel()
		s.notifies.ServeNotify(ctx, w, m, key, tsigErr)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), PipelineTimeout)
	defer cancel()
	var ip netip.Addr
	switch a := w.RemoteAddr().(type) {
	case *net.UDPAddr:
		ip, _ = netip.AddrFromSlice(a.IP)
	case *net.TCPAddr:
		ip, _ = netip.AddrFromSlice(a.IP)
	}
	req := &Request{Msg: m, ClientIP: ip.Unmap()}
	// Nothing is refused here -- verification is non-enforcing by design, and
	// no path in the pipeline is transfer-only. key and tsigErr are what was
	// computed above, before the branch; see req.RequireTSIG().
	req.tsig = &tsigState{key: key, err: tsigErr}

	// Finish shaping the response before WriteMsg computes the TSIG signature.
	resp, err := s.handler.ServeDNS(ctx, req)
	resp = shapeReply(req, resp, err, s.encrypted)

	// Sign replies to verified requests (RFC 8945 §5.3).
	var sig *dns.TSIG
	if tsigErr == nil && key != "" {
		sig = ReplyTSIG(resp.Msg, key, m.IsTsig())
	}

	// TCP is never truncated: it has no datagram limit to fit inside.
	if _, isUDP := w.RemoteAddr().(*net.UDPAddr); isUDP {
		FitUDPReply(resp.Msg, m, sig)
	}
	if sig != nil {
		resp.Msg.Extra = append(resp.Msg.Extra, sig)
	}
	if err := w.WriteMsg(resp.Msg); err != nil {
		slog.Error("write response error", "err", err)
	}
}

// shapeReply applies the common SERVFAIL fallback, EDNS handling and padding before
// transport-specific framing.
func shapeReply(req *Request, resp *Response, err error, encrypted bool) *Response {
	if err != nil || resp == nil || resp.Msg == nil {
		resp = Servfail(req)
	}

	// RFC 6891: echo EDNS on any OPT-less reply to an EDNS query, which covers both
	// a locally synthesized response (SetReply/SetRcode) and an upstream one that
	// dropped its OPT.
	if opt := req.Msg.IsEdns0(); opt != nil {
		if resp.Msg.IsEdns0() == nil {
			resp.Msg.SetEdns0(1232, opt.Do())
		}
	} else {
		dropOPT(resp.Msg)
	}

	// RFC 8467 §4.2. Only when the client padded, and only on an encrypted
	// transport: a plaintext reply gains nothing from padding and costs
	// bytes.
	if encrypted && hasPadding(req.Msg) {
		if err := Pad(resp.Msg, PaddingBlockResponse); err != nil {
			slog.Error("padding the reply", "err", err)
		}
	}

	return resp
}

// FitUDPReply trims the reply to the client's UDP budget, reserving space for sig
// when signing.
func FitUDPReply(reply, req *dns.Msg, sig *dns.TSIG) {
	fitUDP(reply, udpBudget(req), sig)
}

// udpBudget reports how many bytes a UDP reply to req may occupy on the wire.
func udpBudget(req *dns.Msg) int {
	size := dns.MinMsgSize
	if opt := req.IsEdns0(); opt != nil {
		size = int(opt.UDPSize())
	}
	// RFC 6891 §6.2.3 sets a minimum UDP payload size of 512 bytes.
	if size < dns.MinMsgSize {
		size = dns.MinMsgSize
	}
	return size
}

// fitUDP trims reply so that what finally goes on the wire fits budget, including
// the TSIG that sig will grow into if there is one.
func fitUDP(reply *dns.Msg, budget int, sig *dns.TSIG) {
	if sig == nil {
		reply.Truncate(budget)
		return
	}
	// The stub carries no MAC yet; WriteMsg fills one in, at most 64 bytes.
	budget -= dns.Len(sig) + maxTSIGMACLen
	if budget >= dns.MinMsgSize {
		reply.Truncate(budget)
		return
	}

	// Below 512 Truncate is no help: it raises any smaller size back up to 512
	// (msg_truncate.go:40), the number already overshot.
	if fitsIn(reply, budget) {
		return
	}
	// Leave room for the signature by truncating the response before signing (RFC
	// 8945 §5.3).
	reply.Rcode = dns.RcodeSuccess
	reply.Truncated = true
	reply.Answer = nil
	reply.Ns = nil
	reply.Extra = ednsOnly(reply.Extra)
}

// fitsIn reports whether reply packs into n bytes, leaving reply.Compress set to
// whatever made that true.
func fitsIn(reply *dns.Msg, n int) bool {
	reply.Compress = false
	if reply.Len() <= n {
		return true
	}
	reply.Compress = true
	b, err := reply.Pack()
	return err == nil && len(b) <= n
}

// ednsOnly retains the OPT record required by RFC 6891 when a signed reply must be
// truncated under RFC 8945.
func dropOPT(m *dns.Msg) {
	m.Extra = slices.DeleteFunc(m.Extra, func(rr dns.RR) bool {
		_, isOPT := rr.(*dns.OPT)
		return isOPT
	})
	if m.Rcode > 0xF {
		m.Rcode = dns.RcodeServerFailure
	}
}

func ednsOnly(extra []dns.RR) []dns.RR {
	for _, rr := range extra {
		if opt, ok := rr.(*dns.OPT); ok {
			return []dns.RR{opt}
		}
	}
	return nil
}
