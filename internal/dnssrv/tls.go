package dnssrv

import "crypto/tls"

// WithTLS makes Start bind a single TCP listener wrapped in TLS, and no UDP socket.
func WithTLS(cfg *tls.Config) Option {
	return func(s *Server) {
		s.tlsConfig = cfg
		s.encrypted = true
	}
}
