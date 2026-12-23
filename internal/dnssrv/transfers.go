package dnssrv

import (
	"context"
	"time"

	"github.com/miekg/dns"
)

// TransferTimeout bounds one outbound zone transfer.
const TransferTimeout = 2 * time.Minute

// Transfers answers AXFR and IXFR, which the pipeline cannot: Handler returns
// exactly one *Response and serve writes exactly one message, while a transfer is a
// sequence of messages on one connection.
type Transfers interface {
	ServeTransfer(ctx context.Context, w dns.ResponseWriter, q *dns.Msg, key string, tsigErr error)
}

// WithTransfers attaches the handler AXFR and IXFR are routed to.
func WithTransfers(t Transfers) Option {
	return func(s *Server) { s.transfers = t }
}

// isTransferQuery identifies AXFR and IXFR requests before ordinary resolution. The
// transfer handler also validates direct calls.
func isTransferQuery(m *dns.Msg) bool {
	if m.Opcode != dns.OpcodeQuery {
		return false
	}
	if len(m.Question) != 1 {
		return false
	}
	switch m.Question[0].Qtype {
	case dns.TypeAXFR, dns.TypeIXFR:
		return true
	}
	return false
}
