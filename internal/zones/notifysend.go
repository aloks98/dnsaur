package zones

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"syscall"
	"time"

	"github.com/aloks98/dnsaur/internal/dnssrv"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/miekg/dns"
)

// Send NOTIFY over UDP and stop retries on a response, an unreachable port or
// timeout (RFC 1996 §3.6).

// ErrNotifyDelivered marks a response that arrived and ended the round, but was not
// NOERROR.
var ErrNotifyDelivered = errors.New("notify answered")

// ErrNotifyUnreachable marks RFC 1996 §3.6's second stop condition, "an ICMP message
// indicating that the port is unreachable", which Go surfaces as ECONNREFUSED on the
// read from a connected UDP socket.
var ErrNotifyUnreachable = errors.New("notify target unreachable")

// defaultNotifySendTimeout bounds how long one Send waits for a response before it
// is reported as an ordinary (retryable) error.
const defaultNotifySendTimeout = 2 * time.Second

// Use a short timeout to keep negative delivery tests fast.
const testNotifySendTimeout = time.Second

// udpSender is the production Sender: a NOTIFY dialed, written, and answered
// over UDP.
type udpSender struct {
	res Lookup
	// timeout bounds dialing and one write-then-read round trip.
	timeout time.Duration
}

// newUDPSender is the production constructor.
func newUDPSender(res Lookup) *udpSender {
	return &udpSender{res: res, timeout: defaultNotifySendTimeout}
}

// NewUDPSenderForTest gives external tests a UDP sender with a short timeout.
func NewUDPSenderForTest() *udpSender {
	return &udpSender{timeout: testNotifySendTimeout}
}

// NewUDPSenderForTestWithResolver creates a test sender with a custom resolver.
func NewUDPSenderForTestWithResolver(res Lookup) *udpSender {
	return &udpSender{res: res, timeout: testNotifySendTimeout}
}

// Send delivers a NOTIFY to target and checks the response per RFC 1996 §3.6.
func (s *udpSender) Send(ctx context.Context, target NotifyTarget, zone string, key *store.TSIGKey) error {
	resolveCtx, cancel := context.WithTimeout(ctx, s.timeout)
	addrs, err := s.resolve(resolveCtx, target)
	cancel()
	if err != nil {
		return err
	}
	if len(addrs) == 0 {
		// Defensive, and knowingly untested: resolve's own contract (see its doc
		// comment) is to never return an empty slice without an error.
		return fmt.Errorf("notify target %q resolved to no addresses to send to", target.Host)
	}

	// Try resolved addresses under one delivery record per configured target.
	var failures []error
	unreachable := 0
	for _, addr := range addrs {
		// Checked before each attempt, exactly as Transfer's own primary loop
		// does, so a cancellation mid-fan-out reports as one instead of as a
		// confusing per-address I/O error.
		if err := ctx.Err(); err != nil {
			return err
		}
		addrCtx, cancel := context.WithTimeout(ctx, s.timeout)
		err := s.sendTo(addrCtx, addr, zone, key)
		cancel()
		if err == nil || errors.Is(err, ErrNotifyDelivered) {
			return err
		}
		if errors.Is(err, ErrNotifyUnreachable) {
			unreachable++
		}
		failures = append(failures, fmt.Errorf("%s: %w", addr, err))
	}

	// Every address's failure is kept for the message, mirroring how Transfer
	// reports "every primary failed".
	detail := errors.Join(failures...)
	if unreachable == len(failures) {
		// Every address gave positive evidence nothing is listening there —
		// the round really is over, not merely one more timeout.
		return fmt.Errorf("%w: %s", ErrNotifyUnreachable, detail)
	}
	return &notifySendErrors{detail: detail}
}

type notifySendErrors struct{ detail error }

func (e *notifySendErrors) Error() string { return e.detail.Error() }

// sendTo runs one NOTIFY exchange against one already-resolved address,
// reading until ctx's deadline rather than stopping at the first packet.
func (s *udpSender) sendTo(ctx context.Context, addr string, zone string, key *store.TSIGKey) error {
	d := net.Dialer{}
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	co := &dns.Conn{Conn: conn}
	m := new(dns.Msg).SetNotify(dns.Fqdn(zone))
	if key != nil {
		// The same provider fetch and probeOne sign under, over a lookup
		// scoped to this one key — see singleTSIGKey.
		co.TsigProvider = dnssrv.NewTSIGProvider(singleTSIGKey{*key})
		m.SetTsig(dns.CanonicalName(key.Name), dns.CanonicalName(key.Algorithm), tsigFudge, time.Now().Unix())
	}

	if err := co.WriteMsg(m); err != nil {
		return classifyNotifyErr(err)
	}

	// Ignore unrelated datagrams until a matching response arrives or the deadline
	// expires.
	for {
		reply, err := co.ReadMsg()
		if err != nil {
			if reply == nil {
				// A socket-level failure — the deadline elapsed, the kernel
				// returned ECONNREFUSED, or the connection is otherwise
				// gone. co.ReadMsgHeader only returns a nil message when the
				// underlying read itself failed (dns.Conn.ReadMsg), so
				// nothing more is coming; end the attempt.
				return classifyNotifyErr(err)
			}
			// A message-level failure: the packet didn't even unpack, or it carried
			// a TSIG that failed to verify.
			continue
		}

		// RFC 1996 §3.6: the response must match the request's query ID and QNAME.
		if reply.Id != m.Id {
			continue
		}
		if len(reply.Question) != 1 || !strings.EqualFold(reply.Question[0].Name, m.Question[0].Name) {
			continue
		}
		// Require a signed response to a signed NOTIFY (RFC 8945 §5.4).
		if key != nil && reply.IsTsig() == nil {
			continue
		}

		if reply.Rcode != dns.RcodeSuccess {
			return fmt.Errorf("%w: %s", ErrNotifyDelivered, dns.RcodeToString[reply.Rcode])
		}
		return nil
	}
}

func (s *udpSender) resolve(ctx context.Context, target NotifyTarget) ([]string, error) {
	if addr, err := netip.ParseAddr(target.Host); err == nil {
		return []string{netip.AddrPortFrom(addr.Unmap(), target.Port).String()}, nil
	}
	res := s.res
	if res == nil {
		res = net.DefaultResolver
	}
	ips, err := res.LookupNetIP(ctx, "ip", target.Host)
	if err != nil {
		return nil, fmt.Errorf("resolving notify target %q: %w", target.Host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("notify target %q resolved to no addresses", target.Host)
	}
	out := make([]string, len(ips))
	for i, ip := range ips {
		out[i] = netip.AddrPortFrom(ip.Unmap(), target.Port).String()
	}
	return out, nil
}

// classifyNotifyErr maps UDP ECONNREFUSED to ErrNotifyUnreachable
// (RFC 1996 §3.6). Timeouts remain retryable.
func classifyNotifyErr(err error) error {
	if errors.Is(err, syscall.ECONNREFUSED) {
		return fmt.Errorf("%w: %w", ErrNotifyUnreachable, err)
	}
	return err
}

// singleTSIGKey exposes the resolved signing key to the DNS server.
type singleTSIGKey struct{ key store.TSIGKey }

func (k singleTSIGKey) ByName(_ context.Context, name string) (store.TSIGKey, bool, error) {
	if !strings.EqualFold(dns.CanonicalName(name), dns.CanonicalName(k.key.Name)) {
		return store.TSIGKey{}, false, nil
	}
	return k.key, true, nil
}
