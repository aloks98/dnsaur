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

// NOTIFY is a DNS opcode, independent of the question type.
func isNotify(m *dns.Msg) bool {
	return m.Opcode == dns.OpcodeNotify
}
