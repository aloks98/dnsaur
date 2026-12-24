package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
)

// Rate-limit unauthenticated requests before paying the Argon2 cost.
const (
	attemptLimit   = 10
	attemptWindow  = time.Minute
	attemptLockout = time.Minute
)

// attemptLimiter counts recent attempts per source and locks a source out once it
// exceeds attemptLimit within attemptWindow.
type attemptLimiter struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]*attemptEntry
	swept   time.Time
}

type attemptEntry struct {
	count       int
	windowStart time.Time
	lockedUntil time.Time
}

func newAttemptLimiter() *attemptLimiter {
	return &attemptLimiter{now: time.Now, entries: map[string]*attemptEntry{}}
}

// allow records one attempt from key and reports whether it may proceed.
func (l *attemptLimiter) allow(key string) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.sweep(now)

	e := l.entries[key]
	if e == nil {
		e = &attemptEntry{windowStart: now}
		l.entries[key] = e
	}
	if now.Before(e.lockedUntil) {
		return e.lockedUntil.Sub(now), false
	}
	if now.Sub(e.windowStart) >= attemptWindow {
		e.count, e.windowStart = 0, now
	}
	e.count++
	if e.count > attemptLimit {
		e.lockedUntil = now.Add(attemptLockout)
		return attemptLockout, false
	}
	return 0, true
}

// sweep drops entries that can no longer refuse anything, so a scan across many
// source addresses cannot grow this map without bound.
func (l *attemptLimiter) sweep(now time.Time) {
	if now.Sub(l.swept) < attemptWindow {
		return
	}
	l.swept = now
	for k, e := range l.entries {
		if now.After(e.lockedUntil) && now.Sub(e.windowStart) >= attemptWindow {
			delete(l.entries, k)
		}
	}
}

// throttle counts this request against its source and, when the source is over its
// budget, answers 429 and reports false.
func (s *Server) throttle(w http.ResponseWriter, r *http.Request) bool {
	retry, ok := s.attempts.allow(s.clientIP(r))
	if ok {
		return true
	}
	secs := int(retry / time.Second)
	if retry%time.Second != 0 {
		secs++
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	errJSON(w, http.StatusTooManyRequests, "too many attempts")
	return false
}

func (s *Server) authRoutes() {
	s.route("GET /api/v1/auth/oidc/start", s.handleOIDCStart)
	s.route("GET /api/v1/auth/oidc/callback", s.handleOIDCCallback)
	s.route("PUT /api/v1/settings/local-admin", s.requireAuth(s.handleLocalAdmin))
	s.route("GET /api/v1/settings/oidc", s.requireAuth(s.handleOIDCSettings))
	s.route("PUT /api/v1/settings/oidc", s.requireAuth(s.handleOIDCUpdate))
	s.route("GET /api/v1/setup", s.handleSetupState)
	s.route("POST /api/v1/setup", s.handleSetup)
	s.route("POST /api/v1/auth/login", s.handleLogin)
	s.route("POST /api/v1/auth/logout", s.requireAuth(s.handleLogout))
	s.route("GET /api/v1/auth/me", s.requireAuth(s.handleMe))
	s.route("POST /api/v1/auth/password", s.requireAuth(s.handlePasswordChange))
	s.route("DELETE /api/v1/auth/sessions", s.requireAuth(s.handleSessionsRevoke))
}

func (s *Server) handleSetupState(w http.ResponseWriter, r *http.Request) {
	req, err := s.deps.Auth.SetupRequired(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	cfg, err := s.oidcConfig(r.Context())
	if err != nil && req {
		storeErr(w, err)
		return
	}
	admin, local, err := s.deps.Store.Users().LocalAdmin(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"setup_required": req && !cfg.reservesSetup(), "oidc_enabled": cfg.enabled(), "local_enabled": local, "passkey_enabled": local && s.hasPasskey(r, admin.ID)})
}

type credsReq struct {
	Username string `json:"username"`
	Password string `json:"password"`
	TOTPCode string `json:"totp_code,omitempty"`
}

func (s *Server) handleSetup(w http.ResponseWriter, r *http.Request) {
	if !s.throttle(w, r) {
		return
	}
	body, ok := decodeOr400[credsReq](w, r)
	if !ok {
		return
	}
	cfg, err := s.oidcConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	required, err := s.deps.Auth.SetupRequired(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	if cfg.reservesSetup() || !required {
		errJSON(w, 409, "setup already completed")
		return
	}
	s.createLocalAdmin(w, r, body, true)
}

func (s *Server) handleLocalAdmin(w http.ResponseWriter, r *http.Request) {
	if userFrom(r).OIDCRole != "admin" {
		errJSON(w, 403, "requires an OIDC administrator")
		return
	}
	if !s.adminSession(w, r) {
		return
	}
	body, ok := decodeOr400[credsReq](w, r)
	if !ok {
		return
	}
	s.oidc.settingsMu.Lock()
	defer s.oidc.settingsMu.Unlock()
	if s.recentAdmin(w, r) {
		s.createLocalAdmin(w, r, body, false)
	}
}

func (s *Server) createLocalAdmin(w http.ResponseWriter, r *http.Request, body credsReq, setup bool) {
	switch err := s.deps.Auth.CreateAdmin(r.Context(), body.Username, body.Password); {
	case err == nil:
		if setup {
			writeJSON(w, http.StatusCreated, map[string]string{"status": "created"})
		} else {
			w.WriteHeader(204)
		}
	case errors.Is(err, auth.ErrSetupDone):
		errJSON(w, http.StatusConflict, "setup already completed")
	case errors.Is(err, auth.ErrInvalidInput):
		errJSON(w, http.StatusBadRequest, err.Error())
	default:
		// Anything else (store failures) must not leak raw storage errors
		// to an unauthenticated caller.
		storeErr(w, err)
	}
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.throttle(w, r) {
		return
	}
	body, ok := decodeOr400[credsReq](w, r)
	if !ok {
		return
	}
	// Global constraint: while first-run setup hasn't happened, login must
	// refuse with 409 rather than fall through to bad-credentials/other
	// errors against a still-empty users table.
	if req, serr := s.deps.Auth.SetupRequired(r.Context()); serr != nil {
		storeErr(w, serr)
		return
	} else if req {
		if cfg, err := s.oidcConfig(r.Context()); err != nil || cfg.reservesSetup() {
			errJSON(w, 401, "bad credentials")
			return
		}
		errJSON(w, http.StatusConflict, "setup required")
		return
	}
	tok, err := s.deps.Auth.Login(r.Context(), body.Username, body.Password, body.TOTPCode)
	switch {
	case errors.Is(err, auth.ErrTOTPRequired):
		errJSON(w, http.StatusPreconditionRequired, "totp code required")
		return
	case errors.Is(err, auth.ErrBadCredentials):
		errJSON(w, http.StatusUnauthorized, "bad credentials")
		return
	case err != nil:
		storeErr(w, err)
		return
	}
	http.SetCookie(w, s.sessionCookie(tok, int(auth.SessionTTL/time.Second), r))
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie("dnsaur_session"); err == nil {
		s.localAuth.Lock()
		_ = s.deps.Auth.Logout(r.Context(), c.Value)
		s.localAuth.Unlock()
	}
	http.SetCookie(w, s.sessionCookie("", -1, r))
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	method, role, name := "local", "admin", u.Username
	if u.OIDCIssuer != "" {
		method, role, name = "oidc", u.OIDCRole, u.OIDCSubject
	}
	response := map[string]any{
		"id": u.ID, "username": name, "totp_enabled": u.TOTPSecret != "", "role": role, "auth_method": method,
	}
	if display := tokenFrom(r).DisplayName; display != "" {
		response["display_name"] = display
	}
	writeJSON(w, http.StatusOK, response)
}

type passwordChange struct {
	CurrentPassword string `json:"current_password"`
	NewPassword     string `json:"new_password"`
}

// Password changes share the login rate limit because both verify a password.
func (s *Server) handlePasswordChange(w http.ResponseWriter, r *http.Request) {
	if !s.throttle(w, r) {
		return
	}
	body, ok := decodeOr400[passwordChange](w, r)
	if !ok {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.revalidate(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	err := s.deps.Auth.ChangePassword(r.Context(), userFrom(r).ID,
		body.CurrentPassword, body.NewPassword, tokenFrom(r).ID)
	switch {
	case err == nil:
		s.localAuth.invalidateEnrollments()
		w.WriteHeader(http.StatusNoContent)
	case errors.Is(err, auth.ErrBadCredentials):
		// Reject a wrong current password as a validation error. A 401 would sign
		// out the authenticated caller.
		errJSON(w, http.StatusBadRequest, "current password is wrong")
	case errors.Is(err, auth.ErrInvalidInput):
		errJSON(w, http.StatusBadRequest, err.Error())
	default:
		storeErr(w, err)
	}
}

// handleSessionsRevoke is "log out everywhere": every session on the account but
// this one.
func (s *Server) handleSessionsRevoke(w http.ResponseWriter, r *http.Request) {
	s.localAuth.Lock()
	err := s.deps.Auth.RevokeOtherSessions(r.Context(), userFrom(r).ID, tokenFrom(r).ID)
	s.localAuth.Unlock()
	if err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) sessionCookie(value string, maxAge int, r *http.Request) *http.Cookie {
	return &http.Cookie{
		Name: "dnsaur_session", Value: value, Path: "/",
		MaxAge: maxAge, HttpOnly: true, SameSite: http.SameSiteStrictMode,
		Secure: s.overHTTPS(r),
	}
}

// overHTTPS reports whether the request reached the user over TLS, which decides the
// session cookie's Secure attribute. r.TLS covers the case where Go terminated TLS
// itself.
func (s *Server) overHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if !s.fromTrustedProxy(r) {
		return false
	}
	// A chain of proxies appends, so the client-facing hop is the first
	// entry (RFC 7239 §7.1 says the same of Forwarded).
	proto, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	return strings.EqualFold(strings.TrimSpace(proto), "https")
}
