package api

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aloks98/dnsaur/internal/auth"
	"github.com/aloks98/dnsaur/internal/config"
	"github.com/aloks98/dnsaur/internal/store"
)

// instance.* stays out of replication and GET /settings.
const oidcKey = store.OIDCSettingsKey

func (s *Server) ReconcileOIDCSessions(ctx context.Context) error {
	cfg, err := s.oidcConfig(ctx)
	if err != nil {
		return err
	}
	return s.deps.Store.ApplyOIDC(ctx, "", cfg.policy())
}

type oidcConfig map[string]string

func (s *Server) storedOIDC(ctx context.Context) (oidcConfig, error) {
	raw, ok, err := s.deps.Store.Settings().Get(ctx, oidcKey)
	if err != nil {
		return nil, err
	}
	values := oidcConfig{}
	if ok {
		if err := json.Unmarshal([]byte(raw), &values); err != nil {
			return nil, err
		}
	}
	if values == nil {
		return nil, errors.New("invalid OIDC settings")
	}
	return values, nil
}

func (s *Server) oidcConfig(ctx context.Context) (oidcConfig, error) {
	values, err := s.storedOIDC(ctx)
	if err != nil {
		return nil, err
	}
	return s.effectiveOIDC(values), nil
}

func (s *Server) effectiveOIDC(stored oidcConfig) oidcConfig {
	cfg := maps.Clone(stored)
	maps.Copy(cfg, s.deps.OIDCEnv)
	if _, pinned := s.deps.OIDCEnv["client_secret"]; !pinned && cfg["issuer"] != stored["secret_issuer"] {
		delete(cfg, "client_secret")
	}
	delete(cfg, "secret_issuer")
	return cfg
}

func (s *Server) oidcLocked(cfg oidcConfig, key string) bool {
	_, pinned := s.deps.OIDCEnv[key]
	return pinned || (key == "issuer" && cfg["issuer"] != "" && s.deps.OIDCEnv["client_secret"] != "")
}

func (c oidcConfig) enabled() bool { return c["enabled"] == "true" && c.validate() == nil }

func oidcURL(raw string, originOnly bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "?#") {
		return false
	}
	if originOnly && u.EscapedPath() != "" && u.EscapedPath() != "/" {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1"))
}

func (c oidcConfig) ttl() time.Duration {
	if c["session_hours"] == "" {
		return 8 * time.Hour
	}
	hours, err := strconv.Atoi(c["session_hours"])
	if err != nil || hours < 1 || hours > 720 {
		return 0
	}
	return time.Duration(hours) * time.Hour
}

func (c oidcConfig) validate() error {
	if c["enabled"] != "true" && c["enabled"] != "false" && c["enabled"] != "" {
		return errors.New("enabled must be true or false")
	}
	if c["enabled"] != "true" {
		return nil
	}
	if v := c["auto_provision"]; v != "" && v != "true" && v != "false" {
		return errors.New("auto_provision must be true or false")
	}
	if c.ttl() == 0 {
		return errors.New("session hours must be between 1 and 720")
	}
	if !c.hasRules("allowed_") && !c.hasRules("admin_") {
		return errors.New("configure at least one access rule")
	}
	for _, key := range []string{"issuer", "client_id", "client_secret", "dashboard_url"} {
		if strings.TrimSpace(c[key]) == "" {
			return errors.New("missing OIDC field: " + key)
		}
	}
	if !oidcURL(c["issuer"], false) {
		return errors.New("enter an HTTPS issuer URL without credentials, query or fragment")
	}
	if !oidcURL(c["dashboard_url"], true) {
		return errors.New("enter the HTTPS dashboard origin without a path")
	}
	return nil
}

func (s *Server) handleOIDCSettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if tokenFrom(r).Scope == "read" {
		errJSON(w, 403, "administrator access required")
		return
	}
	_, local, err := s.deps.Store.Users().LocalAdmin(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	cfg, err := s.oidcConfig(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	locked := []string{}
	for _, k := range config.OIDCFields {
		if s.oidcLocked(cfg, k) {
			locked = append(locked, k)
		}
	}
	hasSecret := cfg["client_secret"] != ""
	delete(cfg, "client_secret")
	writeJSON(w, 200, map[string]any{"values": cfg, "locked": locked, "has_secret": hasSecret, "has_local_admin": local})
}

type oidcUpdate struct {
	CurrentPassword string            `json:"current_password"`
	Values          map[string]string `json:"values"`
}

func (s *Server) adminSession(w http.ResponseWriter, r *http.Request) bool {
	tok := tokenFrom(r)
	if tok.Kind != "session" || tok.Scope != "write" {
		errJSON(w, 403, "administrator session required")
		return false
	}
	return s.throttle(w, r)
}

func (s *Server) recentAdmin(w http.ResponseWriter, r *http.Request) bool {
	tok := tokenFrom(r)
	if !s.revalidate(r) || (userFrom(r).OIDCIssuer != "" && !s.oidc.recent[tok.TokenHash].recent(s.deps.Auth.Now())) {
		errJSON(w, 403, "sign in again to change authentication settings")
		return false
	}
	return true
}

func (s *Server) handleOIDCUpdate(w http.ResponseWriter, r *http.Request) {
	if !s.adminSession(w, r) {
		return
	}
	req, ok := decodeOr400[oidcUpdate](w, r)
	if !ok {
		return
	}
	if userFrom(r).OIDCIssuer == "" {
		if match, err := auth.VerifyPassword(userFrom(r).PasswordHash, req.CurrentPassword); err != nil || !match {
			errJSON(w, 400, "current password is incorrect")
			return
		}
	}
	s.oidc.settingsMu.Lock()
	defer s.oidc.settingsMu.Unlock()
	if !s.recentAdmin(w, r) {
		return
	}
	stored, err := s.storedOIDC(r.Context())
	if err != nil {
		storeErr(w, err)
		return
	}
	if len(req.Values) == 0 {
		errJSON(w, 400, "no settings to write")
		return
	}
	previousSecret := stored["client_secret"]
	current := s.effectiveOIDC(stored)
	for k, v := range req.Values {
		if s.oidcLocked(current, k) || !slices.Contains(config.OIDCFields, k) {
			errJSON(w, 400, "unknown or environment-managed OIDC field")
			return
		}
		stored[k] = v
	}
	issuer := s.effectiveOIDC(stored)["issuer"]
	if secret, replaced := req.Values["client_secret"]; replaced {
		if secret != "" && (issuer == "" || (issuer != stored["secret_issuer"] && secret == previousSecret)) {
			errJSON(w, 400, "enter the issuer and a new client secret")
			return
		}
		stored["secret_issuer"] = issuer
	} else if issuer != current["issuer"] && stored["client_secret"] != "" {
		errJSON(w, 400, "enter the new client secret when changing issuer")
		return
	}
	cfg := s.effectiveOIDC(stored)
	if err := cfg.validate(); err != nil {
		errJSON(w, 400, err.Error())
		return
	}

	if userFrom(r).OIDCIssuer != "" && !cfg.preservesAdmin(current, s.oidc.recent[tokenFrom(r).TokenHash]) {
		if _, found, err := s.deps.Store.Users().LocalAdmin(r.Context()); err != nil {
			storeErr(w, err)
			return
		} else if !found {
			errJSON(w, 400, "create a local administrator before changing providers or removing your admin access")
			return
		}
	}
	raw, err := json.Marshal(stored)
	if err == nil {
		err = s.deps.Store.ApplyOIDC(r.Context(), string(raw), cfg.policy())
	}
	if err != nil {
		storeErr(w, err)
		return
	}
	if !maps.Equal(current, cfg) {
		s.oidc.generation++
		s.agentOAuth.invalidate()
		clear(s.oidc.recent)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c oidcConfig) preservesAdmin(current oidcConfig, i oidcIdentity) bool {
	for _, k := range []string{"issuer", "client_id", "client_secret", "dashboard_url", "groups_claim", "scopes"} {
		if c[k] != current[k] {
			return false
		}
	}
	return c.enabled() && c.role(i) == "admin"
}

// A broken OIDC deployment must not expose unauthenticated admin creation.
func (c oidcConfig) reservesSetup() bool { return c["enabled"] != "" && c["enabled"] != "false" }
