package api

import (
	"maps"
	"net/http"
	"sync"

	"github.com/aloks98/dnsaur/internal/auth"
)

// Serialize factor changes with enrollment so earlier proof cannot authorize a later change.
type localAuthState struct {
	sync.Mutex
	limiter *attemptLimiter
	pending map[string]keyChallenge
	totp    map[string]totpSetup
}

func (s *Server) localSession(next http.HandlerFunc) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		tok := tokenFrom(r)
		if userFrom(r).OIDCIssuer != "" || tok.Kind != "session" || tok.Scope != "write" {
			errJSON(w, 403, "local administrator session required")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		next(w, r)
	})
}

func (s *Server) currentLocalSession(r *http.Request) bool {
	tok := tokenFrom(r)
	u, at, err := s.deps.Auth.Revalidate(r.Context(), tok.TokenHash)
	prev := userFrom(r)
	return err == nil && at.ID == tok.ID && u.ID == prev.ID && u.OIDCIssuer == "" &&
		at.Kind == "session" && at.Scope == "write" && u.PasswordHash == prev.PasswordHash && u.TOTPSecret == prev.TOTPSecret
}

func (s *Server) confirmPassword(w http.ResponseWriter, r *http.Request, password string) bool {
	if !s.throttle(w, r) {
		return false
	}
	if ok, err := auth.VerifyPassword(userFrom(r).PasswordHash, password); err != nil || !ok {
		errJSON(w, 400, "check your current password")
		return false
	}
	return true
}

func (a *localAuthState) invalidateEnrollments() {
	clear(a.totp)
	maps.DeleteFunc(a.pending, func(_ string, c keyChallenge) bool { return c.tokenHash != "" })
}

type localProof struct {
	Password string `json:"current_password"`
	Code     string `json:"totp_code"`
}

func (s *Server) confirmLocal(w http.ResponseWriter, r *http.Request, p localProof) bool {
	if !s.throttle(w, r) {
		return false
	}
	if s.deps.Auth.VerifyLocal(r.Context(), userFrom(r), p.Password, p.Code) != nil {
		errJSON(w, 400, "check your current password and authenticator code")
		return false
	}
	return true
}
