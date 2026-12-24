package api

import (
	"bytes"
	"encoding/base64"
	"image/png"
	"maps"
	"net/http"
	"time"

	"github.com/pquerna/otp"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/store"
)

func (s *Server) tokensRoutes() {
	s.route("GET /api/v1/tokens", s.requireAuth(s.handleTokensList))
	s.route("POST /api/v1/tokens", s.requireAuth(s.handleTokenCreate))
	s.route("DELETE /api/v1/tokens/{id}", s.requireAuth(s.handleTokenRevoke))
	s.route("POST /api/v1/auth/totp/start", s.localSession(s.handleTOTPStart))
	s.route("POST /api/v1/auth/totp/confirm", s.localSession(s.handleTOTPConfirm))
	s.route("POST /api/v1/auth/totp/disable", s.localSession(s.handleTOTPDisable))
}

func (s *Server) handleTokensList(w http.ResponseWriter, r *http.Request) {
	list, err := s.deps.Auth.ListAPITokens(r.Context(), userFrom(r).ID)
	if err != nil {
		storeErr(w, err)
		return
	}
	if list == nil {
		list = []store.AuthToken{} // encode as [] rather than null
	}
	writeJSON(w, http.StatusOK, list)
}

type tokenCreate struct {
	Name  string `json:"name"`
	Scope string `json:"scope"` // Empty defaults to REST write.
	// ExpiresAt is unix ms the token stops working.
	ExpiresAt int64 `json:"expires_at"`
}

func (s *Server) handleTokenCreate(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[tokenCreate](w, r)
	if !ok {
		return
	}
	if body.Name == "" {
		errJSON(w, http.StatusBadRequest, "name required")
		return
	}
	if auth.IsMCPScope(body.Scope) && tokenFrom(r).Kind != "session" {
		errJSON(w, 403, "creating MCP tokens requires a local administrator session")
		return
	}
	if body.Scope == "" {
		body.Scope = "write"
	}
	// A stamp already in the past would mint a credential that is dead on arrival:
	// the create answers 201 with a token, and the very next request with it is 401.
	if body.ExpiresAt != 0 && body.ExpiresAt <= s.deps.Auth.Now().UnixMilli() {
		errJSON(w, http.StatusBadRequest, "expires_at must be a unix-ms time in the future")
		return
	}
	// Serialize the final check and issuance with logout and credential revocation.
	s.localAuth.Lock()
	if !s.revalidate(r) {
		s.localAuth.Unlock()
		errJSON(w, http.StatusUnauthorized, "sign in again")
		return
	}
	id, plain, err := s.deps.Auth.CreateAPIToken(r.Context(), userFrom(r).ID, body.Name, body.Scope, body.ExpiresAt)
	s.localAuth.Unlock()
	if err != nil {
		errJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	// The plaintext is not part of the token row and never readable again —
	// it is the one field this answer carries that no GET ever will.
	created(w, resourceURL("tokens", id), map[string]any{"id": id, "token": plain})
}

func (s *Server) handleTokenRevoke(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, http.StatusBadRequest, "bad id")
		return
	}
	// storeErr, so only "no such token of yours" is a 404 — RevokeToken wraps
	// store.ErrNotFound for exactly that case.
	s.localAuth.Lock()
	err := s.deps.Auth.RevokeToken(r.Context(), userFrom(r).ID, id)
	s.localAuth.Unlock()
	if err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// qrPixels is twice the 160px the dashboard displays the code at, so it
// stays sharp on a hidpi screen.
const qrPixels = 320

type totpSetup struct {
	secretHash string
	expires    time.Time
}

func (s *Server) handleTOTPStart(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	if u.TOTPSecret != "" {
		errJSON(w, 409, "disable the existing authenticator first")
		return
	}
	if !s.throttle(w, r) {
		return
	}
	secret, otpURL, err := s.deps.Auth.EnableTOTPStart(r.Context(), u.ID, u.Username)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "totp generation failed")
		return
	}
	qr, err := totpQRPNG(otpURL)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "totp generation failed")
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	now := s.deps.Auth.Now()
	maps.DeleteFunc(s.localAuth.totp, func(_ string, setup totpSetup) bool { return !now.Before(setup.expires) })
	s.localAuth.totp[tokenFrom(r).TokenHash] = totpSetup{auth.HashToken(secret), now.Add(5 * time.Minute)}
	writeJSON(w, http.StatusOK, map[string]string{
		"secret":      secret,
		"otpauth_url": otpURL,
		"qr_png":      qr,
	})
}

// totpQRPNG renders the enrollment URL as a base64 PNG.
func totpQRPNG(otpURL string) (string, error) {
	key, err := otp.NewKeyFromURL(otpURL)
	if err != nil {
		return "", err
	}
	img, err := key.Image(qrPixels, qrPixels)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

type totpProof struct {
	Password string `json:"current_password"`
	Code     string `json:"code"`
}

func (s *Server) handleTOTPConfirm(w http.ResponseWriter, r *http.Request) {
	if userFrom(r).TOTPSecret != "" {
		errJSON(w, 409, "disable the existing authenticator first")
		return
	}
	body, ok := decodeOr400[struct {
		totpProof
		Secret string `json:"secret"`
	}](w, r)
	if !ok || !s.confirmPassword(w, r, body.Password) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	tok := tokenFrom(r)
	setup, ok := s.localAuth.totp[tok.TokenHash]
	if !ok || !s.deps.Auth.Now().Before(setup.expires) || auth.HashToken(body.Secret) != setup.secretHash {
		errJSON(w, 400, "restart authenticator setup")
		return
	}
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	if err := s.deps.Auth.EnableTOTPConfirm(r.Context(), userFrom(r).ID, body.Secret, body.Code, tok.ID); err != nil {
		errJSON(w, 400, "invalid authenticator code")
		return
	}
	s.localAuth.invalidateEnrollments()
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleTOTPDisable(w http.ResponseWriter, r *http.Request) {
	body, ok := decodeOr400[totpProof](w, r)
	if !ok || !s.confirmPassword(w, r, body.Password) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	if err := s.deps.Auth.DisableTOTP(r.Context(), userFrom(r).ID, body.Code, tokenFrom(r).ID); err != nil {
		errJSON(w, 400, "enter a fresh authenticator code")
		return
	}
	s.localAuth.invalidateEnrollments()
	w.WriteHeader(http.StatusNoContent)
}
