package api

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/aloks98/dnsaur/internal/store"
	"golang.org/x/net/publicsuffix"
)

func (s *Server) ReconcilePasskeySessions(ctx context.Context) error {
	cfg, err := s.passkeyConfig(ctx)
	if err != nil {
		return err
	}
	_, err = cfg.origin()
	return s.deps.Store.ApplyPasskeys(ctx, "", cfg["enabled"] == "true" && err == nil)
}

type passkeyConfig map[string]string

func (s *Server) passkeyRoutes() {
	s.route("POST /api/v1/auth/passkeys/login/start", s.startKeyLogin)
	s.route("POST /api/v1/auth/passkeys/login/finish", s.finishKeyLogin)
	s.route("GET /api/v1/auth/passkeys", s.localSession(s.listPasskeys))
	s.route("PUT /api/v1/auth/passkeys/{id}", s.localSession(s.renamePasskey))
	s.route("POST /api/v1/auth/passkeys/{id}/revoke", s.localSession(s.revokePasskey))
	s.route("POST /api/v1/auth/passkeys/register/start", s.localSession(s.startRegistration))
	s.route("POST /api/v1/auth/passkeys/register/finish", s.localSession(s.finishRegistration))
	s.route("GET /api/v1/settings/passkeys", s.localSession(s.passkeySettings))
	s.route("PUT /api/v1/settings/passkeys", s.localSession(s.updatePasskeySettings))
}

type passkeyProof struct {
	Password string `json:"current_password"`
	Code     string `json:"totp_code"`
}

func (s *Server) confirmLocal(w http.ResponseWriter, r *http.Request, p passkeyProof) bool {
	if !s.throttle(w, r) {
		return false
	}
	if s.deps.Auth.VerifyLocal(r.Context(), userFrom(r), p.Password, p.Code) != nil {
		errJSON(w, 400, "check your current password and authenticator code")
		return false
	}
	return true
}

func (s *Server) savedPasskeys(ctx context.Context) (passkeyConfig, error) {
	raw, ok, err := s.deps.Store.Settings().Get(ctx, store.PasskeySettingsKey)
	cfg := passkeyConfig{}
	if err == nil && ok {
		err = json.Unmarshal([]byte(raw), &cfg)
	}
	if cfg == nil {
		return nil, errors.New("invalid passkey settings")
	}
	return cfg, err
}

func (s *Server) passkeyConfig(ctx context.Context) (passkeyConfig, error) {
	cfg, err := s.savedPasskeys(ctx)
	if err != nil {
		return nil, err
	}
	maps.Copy(cfg, s.deps.PasskeyEnv)
	return cfg, nil
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func (c passkeyConfig) origin() (*url.URL, error) {
	raw := strings.TrimSuffix(strings.ToLower(c["origin"]), "/")
	invalid := errors.New("use an HTTPS dashboard origin with a DNS name, or http://localhost for development")
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Path != "" || strings.ContainsAny(raw, "?#") || strings.HasSuffix(u.Host, ":") {
		return nil, invalid
	}
	host := u.Hostname()
	if u.Scheme != "https" && (host != "localhost" || u.Scheme != "http") {
		return nil, invalid
	}
	if _, err := netip.ParseAddr(host); err == nil || len(host) > 253 {
		return nil, invalid
	}
	if suffix, _ := publicsuffix.PublicSuffix(host); host != "localhost" && suffix == host {
		return nil, invalid
	}
	for part := range strings.SplitSeq(host, ".") {
		if !dnsLabel.MatchString(part) {
			return nil, invalid
		}
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return nil, invalid
		}
		if (u.Scheme == "https" && n == 443) || (u.Scheme == "http" && n == 80) {
			u.Host = host
		}
	}
	return u, nil
}

func (s *Server) passkeySettings(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.passkeyConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	locked := []string{}
	for _, k := range []string{"enabled", "origin"} {
		if _, ok := s.deps.PasskeyEnv[k]; ok {
			locked = append(locked, k)
		}
	}
	writeJSON(w, 200, map[string]any{"values": cfg, "locked": locked})
}

func (s *Server) updatePasskeySettings(w http.ResponseWriter, r *http.Request) {
	req, ok := decodeOr400[struct {
		passkeyProof
		Values passkeyConfig `json:"values"`
	}](w, r)
	if !ok || !s.confirmLocal(w, r, req.passkeyProof) {
		return
	}
	s.localAuth.Lock()
	defer s.localAuth.Unlock()
	if !s.currentLocalSession(r) {
		errJSON(w, 401, "sign in again")
		return
	}
	saved, err := s.savedPasskeys(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	if len(req.Values) == 0 {
		errJSON(w, 400, "no changes")
		return
	}
	for k, v := range req.Values {
		if _, locked := s.deps.PasskeyEnv[k]; locked || (k != "enabled" && k != "origin") {
			errJSON(w, 400, "unknown or environment-managed passkey setting")
			return
		}
		saved[k] = v
	}
	cfg := maps.Clone(saved)
	maps.Copy(cfg, s.deps.PasskeyEnv)
	if v := cfg["enabled"]; v != "" && v != "true" && v != "false" {
		errJSON(w, 400, "enabled must be true or false")
		return
	}
	if cfg["enabled"] == "true" || req.Values["origin"] != "" {
		if _, err := cfg.origin(); err != nil {
			errJSON(w, 400, err.Error())
			return
		}
	}
	raw, err := json.Marshal(saved)
	if err == nil {
		err = s.deps.Store.ApplyPasskeys(r.Context(), string(raw), cfg["enabled"] == "true")
	}
	if err != nil {
		storeErr(w, err)
		return
	}
	clear(s.localAuth.pending)
	if cfg["enabled"] != "true" && tokenFrom(r).PasskeyID != 0 {
		http.SetCookie(w, s.sessionCookie("", -1, r))
	}
	w.WriteHeader(204)
}
