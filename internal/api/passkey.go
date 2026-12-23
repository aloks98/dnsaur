package api

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/store"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/webauthn"
)

type keyUser struct {
	handle, name string
	credentials  []webauthn.Credential
}

func (u keyUser) WebAuthnID() []byte                         { return []byte(u.handle) }
func (u keyUser) WebAuthnName() string                       { return u.name }
func (u keyUser) WebAuthnDisplayName() string                { return u.name }
func (u keyUser) WebAuthnCredentials() []webauthn.Credential { return u.credentials }

const challengeTTL = 3 * time.Minute

type keyChallenge struct {
	session         *webauthn.SessionData
	expires         time.Time
	tokenHash, name string
}

func (s *Server) keyProvider(w http.ResponseWriter, r *http.Request) *webauthn.WebAuthn {
	w.Header().Set("Cache-Control", "no-store")
	cfg, err := s.passkeyConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return nil
	}
	origin, err := cfg.origin()
	if cfg["enabled"] != "true" || err != nil {
		errJSON(w, 400, "passkeys unavailable")
		return nil
	}
	if r.Header.Get("Origin") != origin.String() || !strings.EqualFold(r.Host, origin.Host) || s.overHTTPS(r) != (origin.Scheme == "https") {
		errJSON(w, 403, "use the configured passkey origin")
		return nil
	}
	timeout := webauthn.TimeoutConfig{Timeout: challengeTTL, Enforce: true}
	provider, err := webauthn.New(&webauthn.Config{
		RPID: origin.Hostname(), RPDisplayName: "dnsaur", RPOrigins: []string{origin.String()},
		AuthenticatorSelection: protocol.AuthenticatorSelection{UserVerification: protocol.VerificationRequired},
		Timeouts:               webauthn.TimeoutsConfig{Login: timeout, Registration: timeout},
	})
	if err != nil {
		errJSON(w, 400, "invalid passkey configuration")
		return nil
	}
	return provider
}

func (s *Server) keyCookie(r *http.Request) *http.Cookie {
	c := &http.Cookie{Name: "dnsaur_passkey", HttpOnly: true, Secure: s.overHTTPS(r), Path: "/", SameSite: http.SameSiteStrictMode}
	if c.Secure {
		c.Name = "__Host-dnsaur_passkey"
	}
	return c
}

// Caller holds the local authentication lock.
func (s *Server) issueChallenge(w http.ResponseWriter, r *http.Request, a keyChallenge, options any) {
	now := s.deps.Auth.Now()
	pending := s.localAuth.pending
	maps.DeleteFunc(pending, func(_ string, c keyChallenge) bool { return !now.Before(c.expires) })
	if len(pending) >= 512 {
		errJSON(w, 429, "too many pending requests")
		return
	}
	cookie := s.keyCookie(r)
	cookie.Value = rand.Text()
	cookie.MaxAge = int(challengeTTL / time.Second)
	a.expires = now.Add(challengeTTL)
	pending[cookie.Value] = a
	http.SetCookie(w, cookie)
	writeJSON(w, 200, options)
}

func (s *Server) takeChallenge(w http.ResponseWriter, r *http.Request, tokenHash string) (keyChallenge, bool) {
	cookie := s.keyCookie(r)
	if supplied, err := r.Cookie(cookie.Name); err == nil {
		a, ok := s.localAuth.pending[supplied.Value]
		delete(s.localAuth.pending, supplied.Value)
		cookie.MaxAge = -1
		http.SetCookie(w, cookie)
		if ok && a.tokenHash == tokenHash && s.deps.Auth.Now().Before(a.expires) {
			return a, true
		}
	}
	errJSON(w, 400, "passkey request expired, try again")
	return keyChallenge{}, false
}

func validKeyName(name string) bool { return name != "" && len(name) <= 100 }

func (s *Server) startRegistration(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeOr400[struct {
		passkeyProof
		Name string `json:"name"`
	}](w, r)
	if !ok {
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if !validKeyName(req.Name) {
		errJSON(w, 400, "enter a passkey name up to 100 bytes")
		return
	}
	if s.keyProvider(w, r) == nil || !s.confirmLocal(w, r, req.passkeyProof) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	provider := s.keyProvider(w, r)
	if provider == nil {
		return
	}
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	u := userFrom(r)
	keys := s.deps.Store.Passkeys()
	handle, err := keys.Handle(r.Context(), u.ID)
	if err != nil {
		storeErr(w, err)
		return
	}
	registered, err := keys.List(r.Context(), u.ID)
	if err != nil {
		storeErr(w, err)
		return
	}
	user := keyUser{handle: handle, name: u.Username}
	for _, k := range registered {
		if k.RPID != provider.Config.RPID {
			continue
		}
		var credential webauthn.Credential
		if err := json.Unmarshal([]byte(k.Credential), &credential); err != nil {
			storeErr(w, err)
			return
		}
		user.credentials = append(user.credentials, credential)
	}
	options, session, err := provider.BeginRegistration(user,
		webauthn.WithResidentKeyRequirement(protocol.ResidentKeyRequirementRequired),
		webauthn.WithExclusions(webauthn.Credentials(user.credentials).CredentialDescriptors()))
	if err != nil {
		errJSON(w, 400, "cannot start registration")
		return
	}
	s.issueChallenge(w, r, keyChallenge{session: session, tokenHash: tokenFrom(r).TokenHash, name: req.Name}, options)
}

// Read before acquiring the lock so a slow browser cannot block another ceremony.
func keyResponse(w http.ResponseWriter, r *http.Request) bool {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		errJSON(w, 400, "invalid passkey response")
		return false
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	return true
}

func (s *Server) finishRegistration(w http.ResponseWriter, r *http.Request) {
	if !keyResponse(w, r) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	provider := s.keyProvider(w, r)
	if provider == nil {
		return
	}
	a, ok := s.takeChallenge(w, r, tokenFrom(r).TokenHash)
	if !ok {
		return
	}
	u := userFrom(r)
	user := keyUser{handle: string(a.session.UserID), name: u.Username}
	credential, err := provider.FinishRegistration(user, *a.session, r)
	if err != nil || !s.currentLocalSession(r) {
		errJSON(w, 400, "could not verify passkey")
		return
	}
	data, err := json.Marshal(credential)
	if err == nil {
		k := store.Passkey{Name: a.name, RPID: provider.Config.RPID, Credential: string(data), CreatedAt: s.deps.Auth.Now().UnixMilli()}
		err = s.deps.Store.Passkeys().Create(r.Context(), u.ID, base64.RawURLEncoding.EncodeToString(credential.ID), k)
	}
	if err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) hasPasskey(r *http.Request, userID int64) bool {
	cfg, err := s.passkeyConfig(r.Context())
	if err != nil || cfg["enabled"] != "true" {
		return false
	}
	origin, err := cfg.origin()
	if err != nil || !strings.EqualFold(r.Host, origin.Host) || s.overHTTPS(r) != (origin.Scheme == "https") {
		return false
	}
	found, err := s.deps.Store.Passkeys().Exists(r.Context(), userID, origin.Hostname())
	return err == nil && found
}

func (s *Server) startKeyLogin(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.localAuth.limiter.allow(s.clientIP(r)); !ok {
		errJSON(w, 429, "too many passkey attempts")
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	provider := s.keyProvider(w, r)
	if provider == nil {
		return
	}
	options, session, err := provider.BeginDiscoverableLogin()
	if err != nil {
		errJSON(w, 400, "cannot start passkey login")
		return
	}
	s.issueChallenge(w, r, keyChallenge{session: session}, options)
}

func (s *Server) finishKeyLogin(w http.ResponseWriter, r *http.Request) {
	if !keyResponse(w, r) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	provider := s.keyProvider(w, r)
	if provider == nil {
		return
	}
	a, ok := s.takeChallenge(w, r, "")
	if !ok {
		return
	}
	ctx := r.Context()
	u, found, err := s.deps.Store.Users().LocalAdmin(ctx)
	if err != nil || !found {
		errJSON(w, 401, "passkey login failed")
		return
	}
	keys := s.deps.Store.Passkeys()
	var key store.Passkey
	lookup := func(id, handle []byte) (webauthn.User, error) {
		var err error
		key, err = keys.Find(ctx, u.ID, provider.Config.RPID, string(handle), base64.RawURLEncoding.EncodeToString(id))
		if err != nil {
			return nil, err
		}
		var credential webauthn.Credential
		if err = json.Unmarshal([]byte(key.Credential), &credential); err != nil {
			return nil, err
		}
		return keyUser{handle: string(handle), name: u.Username, credentials: []webauthn.Credential{credential}}, nil
	}
	_, verified, err := provider.FinishPasskeyLogin(lookup, *a.session, r)
	if err != nil || verified.Authenticator.CloneWarning {
		errJSON(w, 401, "passkey login failed")
		return
	}
	updated, err := json.Marshal(verified)
	if err != nil {
		storeErr(w, err)
		return
	}
	key.LastUsed = s.deps.Auth.Now().UnixMilli()
	key.Credential = string(updated)
	if err := keys.Used(ctx, u.ID, key); err != nil {
		storeErr(w, err)
		return
	}
	session, err := s.deps.Auth.NewPasskeySession(ctx, u, key.ID)
	if err != nil {
		storeErr(w, err)
		return
	}
	http.SetCookie(w, s.sessionCookie(session, int(auth.SessionTTL/time.Second), r))
	w.WriteHeader(204)
}

func (s *Server) listPasskeys(w http.ResponseWriter, r *http.Request) {
	keys, err := s.deps.Store.Passkeys().List(r.Context(), userFrom(r).ID)
	if err != nil {
		storeErr(w, err)
		return
	}
	writeJSON(w, 200, keys)
}

func (s *Server) renamePasskey(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeOr400[struct {
		Name string `json:"name"`
	}](w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	req.Name = strings.TrimSpace(req.Name)
	if !ok || !validKeyName(req.Name) {
		errJSON(w, 400, "invalid passkey ID or name")
		return
	}
	if err := s.deps.Store.Passkeys().Rename(r.Context(), userFrom(r).ID, id, req.Name); err != nil {
		storeErr(w, err)
		return
	}
	w.WriteHeader(204)
}

func (s *Server) revokePasskey(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r)
	if !ok {
		errJSON(w, 400, "invalid passkey ID")
		return
	}
	proof, ok := decodeOr400[passkeyProof](w, r)
	if !ok || !s.confirmLocal(w, r, proof) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	if err := s.deps.Store.Passkeys().Revoke(r.Context(), userFrom(r).ID, id); err != nil {
		storeErr(w, err)
		return
	}
	if tokenFrom(r).PasskeyID == id {
		http.SetCookie(w, s.sessionCookie("", -1, r))
	}
	w.WriteHeader(204)
}
