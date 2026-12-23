package dnssrv

import (
	"context"
	"time"

	"github.com/miekg/dns"
)

// NotifyTimeout bounds answering one NOTIFY.
const NotifyTimeout = 10 * time.Second

// Notifies handles NOTIFY before normal resolution so update requests never reach
// the forwarder.
type Notifies interface {
	ServeNotify(ctx context.Context, w dns.ResponseWriter, m *dns.Msg, key string, tsigErr error)
}

// WithNotifies attaches the handler NOTIFY is routed to.
func WithNotifies(n Notifies) Option {
	return func(s *Server) { s.notifies = n }
}

// isNotify reports whether m is a NOTIFY: an opcode, not a qtype, which is why this
// is a second branch rather than another case in isTransferQuery — there is no qtype
// that means "notify".
func isNotify(m *dns.Msg) bool {
	return m.Opcode == dns.OpcodeNotify
}
