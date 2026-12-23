package dnssrv

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/miekg/dns"
)

// dohPath is the fixed endpoint for DNS over HTTPS.
const dohPath = "/dns-query"

// dohContentType is RFC 8484 §6's media type for both the request and the response
// body.
const dohContentType = "application/dns-message"

// DoHServer serves RFC 8484 DNS-over-HTTPS at /dns-query.
type DoHServer struct {
	addr      string
	handler   Handler
	tlsConfig *tls.Config

	httpSrv *http.Server
	bound   string
}

// dohReadHeaderTimeout limits how long a client can occupy a connection while
// sending headers.
const dohReadHeaderTimeout = 5 * time.Second

// dohReadTimeout also bounds reading the DNS message body.
const dohReadTimeout = 10 * time.Second

// dohWriteTimeout bounds writing the response -- one DNS answer, same size ceiling
// as the request.
const dohWriteTimeout = 10 * time.Second

// encryptedIdleTimeout limits idle connections between encrypted DNS queries.
const encryptedIdleTimeout = 180 * time.Second

// NewDoHServer dispatches DNS queries to h. Supply a certificate or GetCertificate
// in tlsCfg and preserve HTTP/2 negotiation.
func NewDoHServer(addr string, h Handler, tlsCfg *tls.Config) *DoHServer {
	cfg := tlsCfg.Clone()
	cfg.NextProtos = slices.Clone(cfg.NextProtos)
	for _, proto := range []string{"h2", "http/1.1"} {
		if !slices.Contains(cfg.NextProtos, proto) {
			cfg.NextProtos = append(cfg.NextProtos, proto)
		}
	}

	s := &DoHServer{addr: addr, handler: h, tlsConfig: cfg}
	mux := http.NewServeMux()
	mux.HandleFunc(dohPath, s.handle)
	s.httpSrv = &http.Server{
		Handler:           mux,
		TLSConfig:         cfg,
		ReadHeaderTimeout: dohReadHeaderTimeout,
		ReadTimeout:       dohReadTimeout,
		WriteTimeout:      dohWriteTimeout,
		IdleTimeout:       encryptedIdleTimeout,
	}
	return s
}

// Start binds a TLS listener and begins serving in the background, the same
// contract as Server.Start: a nil return means the socket is bound and
// Addr() is valid, not that serving has necessarily begun yet.
func (s *DoHServer) Start() error {
	ln, err := tls.Listen("tcp", s.addr, s.tlsConfig)
	if err != nil {
		return err
	}
	s.bound = ln.Addr().String()
	go func() {
		if err := s.httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("doh server error", "err", err)
		}
	}()
	return nil
}

func (s *DoHServer) Addr() string { return s.bound }

func (s *DoHServer) Shutdown(ctx context.Context) error {
	return s.httpSrv.Shutdown(ctx)
}

// handle answers one HTTP request as RFC 8484 §4.1's query/response
// exchange.
func (s *DoHServer) handle(w http.ResponseWriter, r *http.Request) {
	wire, code, err := readQuery(r)
	if err != nil {
		http.Error(w, err.Error(), code)
		return
	}
	m := new(dns.Msg)
	if err := m.Unpack(wire); err != nil {
		http.Error(w, "malformed DNS message", http.StatusBadRequest)
		return
	}

	if reply, ok := acceptQuery(m); !ok {
		if reply == nil {
			// The one case with nothing to say back; see acceptQuery.
			http.Error(w, "message is a response, not a query", http.StatusBadRequest)
			return
		}
		s.write(w, reply)
		return
	}

	if isTransferQuery(m) || isNotify(m) {
		// Refuse these operations locally so they cannot reach an upstream.
		refused := new(dns.Msg)
		refused.SetRcode(m, dns.RcodeRefused)
		s.write(w, refused)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), PipelineTimeout)
	defer cancel()

	req := &Request{Msg: m, ClientIP: clientAddr(r)}
	// Nobody verified a signature on this request: there is no miekg parse
	// on the DoH path for a TsigProvider to run during, so RequireTSIG must
	// report ErrTSIGUnavailable rather than let a handler read an
	// unexamined message as "checked and fine". See tsig.go's tsigState.
	req.tsig = unverifiedTSIG()

	// Apply the same SERVFAIL, EDNS and padding rules as the other transports.
	resp, err := s.handler.ServeDNS(ctx, req)
	resp = shapeReply(req, resp, err, true)

	// Echo the client's message ID (RFC 8484 §4.1).
	s.write(w, resp.Msg)
}

// acceptQuery applies the DNS server's message checks to DoH, which bypasses
// dns.Server. It returns the response to send for rejected messages.
func acceptQuery(m *dns.Msg) (*dns.Msg, bool) {
	if m.Response {
		return nil, false
	}

	if m.Opcode != dns.OpcodeQuery && m.Opcode != dns.OpcodeNotify {
		reply := new(dns.Msg)
		reply.SetRcode(m, dns.RcodeNotImplemented)
		return reply, false
	}

	if len(m.Question) != 1 || len(m.Answer) > 1 || len(m.Ns) > 1 || len(m.Extra) > 2 {
		reply := new(dns.Msg)
		reply.SetRcode(m, dns.RcodeFormatError)
		// SetReply copies the request's opcode, and for a FORMERR that has
		// to be forced back to QUERY the way miekg does it: the reply
		// carries none of the sections the other opcode's counts describe.
		reply.Opcode = dns.OpcodeQuery
		return reply, false
	}

	return nil, true
}

// write packs m and sends it with the content type RFC 8484 §6 requires.
func (s *DoHServer) write(w http.ResponseWriter, m *dns.Msg) {
	wire, err := m.Pack()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", dohContentType)
	w.Header().Set("Cache-Control", "max-age="+strconv.FormatUint(uint64(maxAge(m)), 10))
	if _, err := w.Write(wire); err != nil {
		slog.Error("doh write response error", "err", err)
	}
}

// maxAge caps HTTP freshness at the smallest DNS TTL (RFC 8484 §5.1).
func maxAge(m *dns.Msg) uint32 {
	var smallest uint32
	found := false
	for _, section := range [][]dns.RR{m.Answer, m.Ns, m.Extra} {
		for _, rr := range section {
			if _, isOPT := rr.(*dns.OPT); isOPT {
				continue
			}
			if ttl := rr.Header().Ttl; !found || ttl < smallest {
				smallest, found = ttl, true
			}
		}
	}
	if !found {
		return 0
	}
	return smallest
}

// readQuery extracts the wire-format message from r under RFC 8484 §4.1's two
// methods, and reports the HTTP status a caller should answer with if it cannot.
func readQuery(r *http.Request) ([]byte, int, error) {
	switch r.Method {
	case http.MethodPost:
		// RFC 8484 §4.1: a POST body is "the DNS message ... with the Content-Type
		// header field set to application/dns-message".
		if err := checkDoHContentType(r.Header.Get("Content-Type")); err != nil {
			return nil, http.StatusUnsupportedMediaType, err
		}
		// A Content-Length that already announces more than the limit is rejected
		// before a single byte of the body is read — "rejected rather than read",
		// not merely truncated after the fact.
		if r.ContentLength > dns.MaxMsgSize {
			return nil, http.StatusRequestEntityTooLarge, fmt.Errorf("body of %d bytes exceeds the %d-byte limit", r.ContentLength, dns.MaxMsgSize)
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, dns.MaxMsgSize+1))
		if err != nil {
			return nil, http.StatusBadRequest, fmt.Errorf("reading body: %w", err)
		}
		if len(body) > dns.MaxMsgSize {
			return nil, http.StatusRequestEntityTooLarge, fmt.Errorf("body exceeds the %d-byte limit", dns.MaxMsgSize)
		}
		return body, 0, nil
	case http.MethodGet:
		enc := r.URL.Query().Get("dns")
		if enc == "" {
			return nil, http.StatusBadRequest, errors.New("missing dns query parameter")
		}
		// base64.RawURLEncoding never decodes to more bytes than it was
		// given, so bounding the encoded string is enough to keep an
		// oversized parameter from being decoded — and held in memory
		// decoded — at all.
		if base64.RawURLEncoding.DecodedLen(len(enc)) > dns.MaxMsgSize {
			return nil, http.StatusRequestEntityTooLarge, fmt.Errorf("dns parameter decodes to more than the %d-byte limit", dns.MaxMsgSize)
		}
		wire, err := base64.RawURLEncoding.DecodeString(enc)
		if err != nil {
			return nil, http.StatusBadRequest, fmt.Errorf("invalid base64url dns parameter: %w", err)
		}
		return wire, 0, nil
	default:
		return nil, http.StatusMethodNotAllowed, fmt.Errorf("method %s not allowed", r.Method)
	}
}

// checkDoHContentType reports why a POST's Content-Type is not the one RFC 8484 §6
// requires, or nil when it is.
func checkDoHContentType(header string) error {
	if header == "" {
		return fmt.Errorf("missing Content-Type: a POST body must be typed %s", dohContentType)
	}
	mediaType, _, err := mime.ParseMediaType(header)
	if err != nil {
		return fmt.Errorf("unparseable Content-Type %q: %w", header, err)
	}
	if !strings.EqualFold(mediaType, dohContentType) {
		return fmt.Errorf("Content-Type %s is not %s", mediaType, dohContentType)
	}
	return nil
}

// clientAddr uses the connection's remote address for client policy. Forwarded
// headers cannot override the DNS client.
func clientAddr(r *http.Request) netip.Addr {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return netip.Addr{}
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}
	}
	return ip.Unmap().WithZone("")
}

// unverifiedTSIG is the tsigState every DoH request carries.
func unverifiedTSIG() *tsigState {
	return &tsigState{err: ErrTSIGUnavailable}
}
